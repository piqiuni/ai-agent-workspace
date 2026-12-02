import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import type { HostConfig, HostRow } from "../db.js";
import { env } from "../env.js";
import { ensureHostEnabled } from "../hostDisabled.js";
import { quote, sshArgs } from "../rpc/ssh.js";
import type {
  SessionStatus,
  SessionSummary,
  TranscriptItem,
  TranscriptTurn,
  ToolCallInfo,
} from "../sessions.js";

export const ACP_PROTOCOL_VERSION = 1;
export const ACP_PROVIDER_ID = "agy";
export const ACP_SESSION_PREFIX = "agy:";
export const ACP_REQUEST_PREFIX = "acp:";

const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_TRANSCRIPT_TURNS = 40;
const MAX_TRANSCRIPT_ITEMS = 240;
const MAX_ITEM_TEXT = 16_000;
const MAX_TOOL_OUTPUT = 16_000;
const MAX_CONFIG_OPTIONS = 32;
const MAX_COMMANDS = 64;
const MAX_PERMISSION_OPTIONS = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const PROMPT_TIMEOUT_MS = 30 * 60_000;

export interface AcpProviderDefinition {
  id: string;
  label: string;
  command: string;
  args: string[];
  envNames: string[];
  argsEnvName: string;
}

/**
 * Declarative ACP launch registry. Only `agy` is enabled for session creation;
 * other entries are reserved for a later verified adapter and are never
 * auto-probed or silently selected.
 */
export const ACP_PROVIDER_REGISTRY: AcpProviderDefinition[] = [
  {
    id: "agy",
    label: "AGY",
    command: "agy",
    args: ["acp"],
    envNames: ["CODEX_HUB_AGY_BIN"],
    argsEnvName: "CODEX_HUB_AGY_ACP_ARGS",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    envNames: ["CODEX_HUB_GEMINI_BIN"],
    argsEnvName: "CODEX_HUB_GEMINI_ACP_ARGS",
  },
  {
    id: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    envNames: ["CODEX_HUB_OPENCODE_BIN"],
    argsEnvName: "CODEX_HUB_OPENCODE_ACP_ARGS",
  },
  {
    id: "cursor-agent",
    label: "Cursor CLI",
    command: "cursor-agent",
    args: ["acp"],
    envNames: ["CODEX_HUB_CURSOR_AGENT_BIN"],
    argsEnvName: "CODEX_HUB_CURSOR_AGENT_ACP_ARGS",
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    command: "copilot",
    args: ["--acp"],
    envNames: ["CODEX_HUB_COPILOT_BIN"],
    argsEnvName: "CODEX_HUB_COPILOT_ACP_ARGS",
  },
  {
    id: "claude-agent-acp",
    label: "Claude Agent ACP",
    command: "claude-agent-acp",
    args: [],
    envNames: ["CODEX_HUB_CLAUDE_AGENT_ACP_BIN"],
    argsEnvName: "CODEX_HUB_CLAUDE_AGENT_ACP_ARGS",
  },
];

export interface AcpUsage {
  used: number | null;
  size: number | null;
  cost: { amount: number; currency: string } | null;
  steps: number;
  updatedAt: number;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options: Array<{ value: string; name: string; description: string | null }> | null;
}

export interface AcpAvailableCommand {
  name: string;
  description: string;
  hint: string | null;
}

export interface AcpPendingPermission {
  requestId: string;
  agentRequestId: number | string;
  sessionId: string;
  canonicalSessionId: string;
  hostId: string;
  title: string;
  toolCallId: string | null;
  options: Array<{ optionId: string; name: string; kind: string }>;
  at: number;
}

export interface AcpSessionSnapshot {
  session: SessionSummary;
  turns: TranscriptTurn[];
  usage: AcpUsage | null;
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
}

export class AcpProviderError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AcpProviderError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new AcpProviderError(status, code, message);
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function bounded(textValue: string, limit: number): string {
  const value = String(textValue ?? "");
  return value.length > limit ? `${value.slice(0, limit)}\n[truncated]` : value;
}

function jsonText(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized ?? String(value);
  } catch {
    return "[unserializable]";
  }
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function definition(providerId: string): AcpProviderDefinition | null {
  return ACP_PROVIDER_REGISTRY.find((entry) => entry.id === providerId) ?? null;
}

export function hostConfigSupportsAcp(
  config: HostConfig,
  providerId = ACP_PROVIDER_ID,
): boolean {
  if (config.enabled === false) return false;
  if (config.kind !== "local" && config.kind !== "ssh") return false;
  const registered = definition(providerId);
  if (!registered) return false;
  if (providerId !== ACP_PROVIDER_ID) return false;
  return true;
}

export function hostSupportsAcp(host: HostRow, providerId = ACP_PROVIDER_ID): boolean {
  return hostConfigSupportsAcp(host.config, providerId);
}

export function acpLaunchForHost(
  host: HostRow,
  providerId = ACP_PROVIDER_ID,
): { command: string; args: string[] } | null {
  const registered = definition(providerId);
  if (!registered || !hostSupportsAcp(host, providerId)) return null;
  if (providerId === ACP_PROVIDER_ID) {
    const configured = String(
      host.config.kind === "local"
        ? host.config.agyBin || env.agyBin || ""
        : host.config.agyBin || "",
    ).trim();
    return {
      command: configured || registered.command,
      args: configuredAcpArgs(registered),
    };
  }
  return { command: registered.command, args: configuredAcpArgs(registered) };
}

function configuredAcpArgs(registered: AcpProviderDefinition): string[] {
  const raw = process.env[registered.argsEnvName];
  if (!raw) return registered.args;
  try {
    const value = JSON.parse(raw);
    if (
      Array.isArray(value) &&
      value.length <= 16 &&
      value.every((entry) => typeof entry === "string" && entry.length <= 2_048)
    ) {
      return value;
    }
  } catch {
    /* invalid override falls back to the documented argv */
  }
  return registered.args;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

export interface AcpTransportOptions {
  host: HostConfig;
  command: string;
  args: string[];
  cwd?: string | null;
  env?: NodeJS.ProcessEnv;
}

/** One JSON-RPC 2.0 connection over newline-delimited stdio. */
export class AcpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly listeners = new Set<(message: JsonRpcMessage) => void>();
  private nextRequestId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private closed = false;
  private fatalError: Error | null = null;

  constructor(options: AcpTransportOptions) {
    const { host, command, args, cwd } = options;
    if (host.kind === "ssh") {
      const remote = [command, ...args].map(quote).join(" ");
      this.child = spawn(
        "ssh",
        [...sshArgs(host), remote],
        {
          env: options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    } else {
      this.child = spawn(
        command,
        args,
        {
          cwd: cwd || undefined,
          env: options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
    }
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.readStdout(chunk));
    this.child.stdin.on("error", (error) => {
      if (!this.closed) this.fail(error);
    });
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrBuffer = bounded(this.stderrBuffer + chunk, MAX_STDERR_BYTES);
    });
    this.child.on("error", (error) => this.fail(error));
    this.child.on("exit", (code, signal) => {
      if (this.closed) return;
      this.fail(
        new Error(
          `ACP agent exited (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`})`,
        ),
      );
    });
  }

  get alive(): boolean {
    return !this.closed && this.fatalError === null;
  }

  get stderrSummary(): string | null {
    const value = this.stderrBuffer.trim();
    return value ? bounded(value, MAX_STDERR_BYTES) : null;
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: "2.0", id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.alive) {
      return Promise.reject(this.fatalError ?? new Error("ACP connection is closed"));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`ACP request timed out: ${method}`));
            }, timeoutMs)
          : null;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(new Error("ACP connection closed"));
    try {
      this.child.stdin.end();
    } catch {
      /* stdin may already be gone */
    }
    try {
      this.child.kill();
    } catch {
      /* best-effort process cleanup */
    }
  }

  private write(message: JsonRpcMessage): void {
    if (!this.alive) return;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error("ACP stdin write failed"));
    }
  }

  private readStdout(chunk: string): void {
    if (!this.alive) return;
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > MAX_LINE_BYTES) {
      this.stdoutBuffer = "";
      this.fail(new Error("ACP stdout frame exceeded the bounded line size"));
      return;
    }
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) this.consume(line);
      if (!this.alive) {
        this.stdoutBuffer = "";
        return;
      }
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private consume(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.fail(new Error("ACP stdout contained non-JSON data"));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.fail(new Error("ACP stdout contained a non-object JSON-RPC message"));
      return;
    }
    const message = parsed as JsonRpcMessage;
    if (
      typeof message.id === "number" &&
      this.pending.has(message.id) &&
      (message.result !== undefined || message.error !== undefined)
    ) {
      const pending = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new Error(
            `${message.error.message ?? "ACP request failed"}${
              message.error.code !== undefined ? ` (${message.error.code})` : ""
            }`,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    for (const listener of this.listeners) listener(message);
  }

  private fail(error: Error): void {
    if (this.fatalError || this.closed) return;
    this.fatalError = error;
    this.rejectPending(error);
    try {
      this.child.kill();
    } catch {
      /* the child may already have exited */
    }
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

interface AcpTurnState {
  id: string;
  status: string;
  startedAt: number;
  completedAt: number | null;
  items: Map<string, TranscriptItem>;
  messageItems: Map<string, string>;
  error: string | null;
}

interface AcpSessionState {
  userId: string;
  hostId: string;
  hostName: string;
  acpSessionId: string;
  canonicalId: string;
  cwd: string;
  title: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  turns: AcpTurnState[];
  currentTurnId: string | null;
  usage: AcpUsage | null;
  configOptions: AcpConfigOption[];
  availableCommands: AcpAvailableCommand[];
  pendingPermissions: Map<string, AcpPendingPermission>;
  listeners: Set<(event: string, data: unknown) => void>;
  adapter: AcpStdioClient;
  turnCounter: number;
  toolCallIds: Set<string>;
  error: string | null;
}

const sessions = new Map<string, AcpSessionState>();

function sessionKey(userId: string, hostId: string, canonicalId: string): string {
  return `${userId}:${hostId}:${canonicalId}`;
}

function canonicalSessionId(acpSessionId: string): string {
  return `${ACP_SESSION_PREFIX}${acpSessionId}`;
}

function basenameOf(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/");
  return path.posix.basename(normalized) || "AGY";
}

function sessionSummary(state: AcpSessionState): SessionSummary {
  return {
    id: state.canonicalId,
    title: state.title,
    cwd: state.cwd,
    nativeProjectId: null,
    projectId: null,
    source: "agy",
    updatedAt: state.updatedAt,
    createdAt: state.createdAt,
    status: state.status,
    model: null,
    reasoningEffort: null,
    preview: state.turns.at(-1)?.items.values().next().value?.text ?? null,
    liveOwner: state.status === "running" ? "hub" : null,
    ownership: state.status === "running" ? "hub-owned" : "unknown",
    rolloutPath: null,
    lastTurnStatus: state.turns.at(-1)?.status ?? null,
  };
}

function transcriptTurn(turn: AcpTurnState): TranscriptTurn {
  return {
    id: turn.id,
    status: turn.status,
    startedAt: turn.startedAt,
    completedAt: turn.completedAt,
    durationMs:
      turn.completedAt === null ? null : Math.max(0, turn.completedAt - turn.startedAt),
    items: [...turn.items.values()].slice(-MAX_TRANSCRIPT_ITEMS),
    error: turn.error,
  };
}

export function acpSessionSnapshot(state: AcpSessionState): AcpSessionSnapshot {
  return {
    session: sessionSummary(state),
    turns: state.turns.slice(-MAX_TRANSCRIPT_TURNS).map(transcriptTurn),
    usage: state.usage,
    configOptions: state.configOptions,
    availableCommands: state.availableCommands,
  };
}

function notify(state: AcpSessionState, event: string, data: unknown): void {
  for (const listener of state.listeners) listener(event, data);
}

function pushTurnPatch(state: AcpSessionState, turn: AcpTurnState): void {
  notify(state, "patch", {
    session: sessionSummary(state),
    turns: [transcriptTurn(turn)],
  });
}

function updateStatus(state: AcpSessionState, status: SessionStatus): void {
  if (state.status === status) return;
  state.status = status;
  state.updatedAt = Date.now();
  notify(state, "status", { threadId: state.canonicalId, status });
}

function ensureTurn(state: AcpSessionState): AcpTurnState | null {
  if (state.currentTurnId) {
    const turn = state.turns.find((entry) => entry.id === state.currentTurnId);
    if (turn) return turn;
  }
  return state.turns.at(-1) ?? null;
}

function itemOfMessage(
  state: AcpSessionState,
  turn: AcpTurnState,
  messageId: string,
  type: "userMessage" | "agentMessage" | "reasoning",
): TranscriptItem {
  const key = `${type}:${messageId}`;
  const existingId = turn.messageItems.get(key);
  if (existingId) {
    const existing = turn.items.get(existingId);
    if (existing) return existing;
  }
  const item: TranscriptItem = {
    id: `${turn.id}:${type}:${messageId}`,
    type,
    text: "",
    media: [],
    raw: null,
  };
  turn.messageItems.set(key, item.id);
  turn.items.set(item.id, item);
  return item;
}

function appendChunk(
  state: AcpSessionState,
  turn: AcpTurnState,
  messageId: string,
  type: "agentMessage" | "reasoning",
  chunk: string,
): void {
  if (!chunk) return;
  const item = itemOfMessage(state, turn, messageId, type);
  item.text = bounded(`${item.text ?? ""}${chunk}`, MAX_ITEM_TEXT);
  state.updatedAt = Date.now();
  pushTurnPatch(state, turn);
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.type === "content") {
      const inner = record.content as Record<string, unknown> | undefined;
      if (inner && inner.type === "text") parts.push(text(inner.text));
    } else if (record.type === "diff") {
      parts.push(bounded(text(record.newText), 4_000));
    }
  }
  return bounded(parts.join("\n"), MAX_TOOL_OUTPUT);
}

function toolInfo(update: Record<string, unknown>, previous?: ToolCallInfo): ToolCallInfo {
  const rawInput = update.rawInput;
  const inputRecord =
    rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : null;
  const command = inputRecord ? text(inputRecord.command) || null : null;
  const output = contentText(update.content);
  const status = text(update.status) || "pending";
  return {
    type: "acp",
    name: text(update.name) || text(update.title) || previous?.name || null,
    namespace: "ACP",
    callId: text(update.toolCallId) || null,
    status,
    arguments: rawInput === undefined || rawInput === null ? previous?.arguments : rawInput,
    argumentsText:
      rawInput === undefined || rawInput === null
        ? previous?.argumentsText ?? null
        : bounded(
            typeof rawInput === "string" ? rawInput : jsonText(rawInput),
            8_000,
          ),
    command: command ?? previous?.command ?? null,
    cwd: null,
    exitCode: null,
    durationMs: null,
    output: output || previous?.output || "",
    stdout: output || previous?.stdout || "",
    stderr: null,
    error:
      status === "failed"
        ? output || previous?.error || "ACP tool call failed"
        : previous?.error ?? null,
    tools: null,
    truncated: output.endsWith("[truncated]"),
  };
}

function applyToolCall(
  state: AcpSessionState,
  turn: AcpTurnState,
  update: Record<string, unknown>,
): void {
  const toolCallId = text(update.toolCallId);
  if (!toolCallId) return;
  state.toolCallIds.add(toolCallId);
  const itemId = `${turn.id}:tool:${toolCallId}`;
  const existing = turn.items.get(itemId);
  const tool = toolInfo(update, existing?.tool);
  const next: TranscriptItem = {
    id: itemId,
    type: "functionCall",
    text: null,
    media: [],
    tool,
    raw: update,
  };
  turn.items.set(itemId, existing ? { ...existing, tool, raw: update } : next);
  turn.status = "running";
  state.updatedAt = Date.now();
  pushTurnPatch(state, turn);
  if (state.usage) {
    state.usage = { ...state.usage, steps: state.toolCallIds.size, updatedAt: Date.now() };
    notify(state, "usage", state.usage);
  }
}

function applyUsage(state: AcpSessionState, update: Record<string, unknown>): void {
  const costRecord =
    update.cost && typeof update.cost === "object"
      ? (update.cost as Record<string, unknown>)
      : null;
  const amount = costRecord ? numberOrNull(costRecord.amount) : null;
  const currency = costRecord ? text(costRecord.currency) : "";
  state.usage = {
    used: numberOrNull(update.used),
    size: numberOrNull(update.size),
    cost:
      amount !== null && currency
        ? { amount, currency }
        : null,
    steps: state.toolCallIds.size,
    updatedAt: Date.now(),
  };
  state.updatedAt = Date.now();
  notify(state, "usage", state.usage);
}

function applyConfigOptions(state: AcpSessionState, values: unknown): void {
  if (!Array.isArray(values)) return;
  const options: AcpConfigOption[] = [];
  for (const entry of values.slice(0, MAX_CONFIG_OPTIONS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const id = text(record.id);
    const type = record.type === "boolean" ? "boolean" : "select";
    if (!id) continue;
    const rawOptions = Array.isArray(record.options) ? record.options : [];
    const flat: Array<{ value: string; name: string; description: string | null }> = [];
    for (const option of rawOptions) {
      if (!option || typeof option !== "object") continue;
      const optionRecord = option as Record<string, unknown>;
      if (Array.isArray(optionRecord.options)) {
        for (const nested of optionRecord.options) {
          if (!nested || typeof nested !== "object") continue;
          const nestedRecord = nested as Record<string, unknown>;
          flat.push({
            value: text(nestedRecord.value),
            name: text(nestedRecord.name),
            description: text(nestedRecord.description) || null,
          });
        }
      } else {
        flat.push({
          value: text(optionRecord.value),
          name: text(optionRecord.name),
          description: text(optionRecord.description) || null,
        });
      }
    }
    options.push({
      id,
      name: text(record.name) || id,
      description: text(record.description) || null,
      category: text(record.category) || null,
      type,
      currentValue:
        type === "boolean" ? record.currentValue === true : text(record.currentValue),
      options: type === "select" ? flat.filter((entry) => entry.value) : null,
    });
  }
  state.configOptions = options;
  notify(state, "config", { configOptions: options });
}

function applyCommands(state: AcpSessionState, values: unknown): void {
  if (!Array.isArray(values)) return;
  const commands: AcpAvailableCommand[] = [];
  for (const entry of values.slice(0, MAX_COMMANDS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const name = text(record.name);
    if (!name) continue;
    const input =
      record.input && typeof record.input === "object"
        ? (record.input as Record<string, unknown>)
        : null;
    commands.push({
      name,
      description: text(record.description),
      hint: input ? text(input.hint) || null : null,
    });
  }
  state.availableCommands = commands;
  notify(state, "commands", { availableCommands: commands });
}

function permissionTitle(params: Record<string, unknown>): string {
  const toolCall =
    params.toolCall && typeof params.toolCall === "object"
      ? (params.toolCall as Record<string, unknown>)
      : null;
  return (
    text(toolCall?.title) ||
    text(toolCall?.toolCallId) ||
    "ACP tool permission"
  );
}

function permissionOptions(params: Record<string, unknown>): Array<{
  optionId: string;
  name: string;
  kind: string;
}> {
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options: Array<{ optionId: string; name: string; kind: string }> = [];
  for (const entry of rawOptions.slice(0, MAX_PERMISSION_OPTIONS)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const optionId = text(record.optionId);
    if (!optionId) continue;
    options.push({
      optionId,
      name: text(record.name) || optionId,
      kind: text(record.kind) || "other",
    });
  }
  return options;
}

function handleAgentRequest(state: AcpSessionState, message: JsonRpcMessage): void {
  if (message.method !== "session/request_permission") {
    if (message.id !== undefined) {
      state.adapter.respondError(message.id, -32601, `unsupported client request: ${message.method}`);
    }
    return;
  }
  if (message.id === undefined) return;
  const params = message.params ?? {};
  const publicId = `${ACP_REQUEST_PREFIX}${state.acpSessionId}:${String(message.id)}`;
  const toolCall =
    params.toolCall && typeof params.toolCall === "object"
      ? (params.toolCall as Record<string, unknown>)
      : null;
  const pending: AcpPendingPermission = {
    requestId: publicId,
    agentRequestId: message.id,
    sessionId: state.acpSessionId,
    canonicalSessionId: state.canonicalId,
    hostId: state.hostId,
    title: permissionTitle(params),
    toolCallId: text(toolCall?.toolCallId) || null,
    options: permissionOptions(params),
    at: Date.now(),
  };
  state.pendingPermissions.set(publicId, pending);
  state.updatedAt = Date.now();
  updateStatus(state, "waiting");
  notify(state, "request", {
    id: publicId,
    method: "session/request_permission",
    params: {
      threadId: state.canonicalId,
      reason: pending.title,
      toolCallId: pending.toolCallId,
      options: pending.options,
    },
    at: pending.at,
  });
}

function handleSessionUpdate(state: AcpSessionState, params: Record<string, unknown>): void {
  const update =
    params.update && typeof params.update === "object"
      ? (params.update as Record<string, unknown>)
      : null;
  if (!update) return;
  const kind = text(update.sessionUpdate);
  if (kind === "usage_update") {
    applyUsage(state, update);
    return;
  }
  if (kind === "config_option_update") {
    applyConfigOptions(state, update.configOptions);
    return;
  }
  if (kind === "available_commands_update") {
    applyCommands(state, update.availableCommands);
    return;
  }
  if (kind === "session_info_update") {
    const title = text(update.title);
    if (title) {
      state.title = title;
      notify(state, "meta", { session: sessionSummary(state) });
    }
    return;
  }
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const turn = ensureTurn(state);
    if (!turn) return;
    const messageId = text(update.messageId) || "main";
    const content =
      update.content && typeof update.content === "object"
        ? (update.content as Record<string, unknown>)
        : null;
    if (content?.type !== "text") return;
    appendChunk(
      state,
      turn,
      messageId,
      kind === "agent_thought_chunk" ? "reasoning" : "agentMessage",
      text(content.text),
    );
    return;
  }
  if (kind === "tool_call" || kind === "tool_call_update") {
    const turn = ensureTurn(state);
    if (!turn) return;
    applyToolCall(state, turn, update);
    return;
  }
  if (kind === "plan") {
    const turn = ensureTurn(state);
    if (!turn) return;
    const itemId = `${turn.id}:plan`;
    turn.items.set(itemId, {
      id: itemId,
      type: "plan",
      text: bounded(
        Array.isArray(update.entries)
          ? update.entries
              .map((entry) =>
                entry && typeof entry === "object"
                  ? text((entry as Record<string, unknown>).content)
                  : "",
              )
              .filter(Boolean)
              .join("\n")
          : "",
        MAX_ITEM_TEXT,
      ),
      media: [],
      raw: update,
    });
    pushTurnPatch(state, turn);
  }
}

function attachSession(state: AcpSessionState): void {
  state.adapter.onMessage((message) => {
    if (message.method === "session/update") {
      const params = message.params ?? {};
      if (
        params.sessionId !== undefined &&
        String(params.sessionId) !== state.acpSessionId
      ) {
        return;
      }
      handleSessionUpdate(state, params);
      return;
    }
    if (message.method && message.id !== undefined) {
      handleAgentRequest(state, message);
    }
  });
}

function initializeParams(): Record<string, unknown> {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: {
      name: "ai-agent-workspace",
      title: "AI Agent Workspace",
      version: process.env.CODEX_HUB_VERSION || "0.1.31",
    },
  };
}

function openClient(options: AcpTransportOptions): AcpStdioClient {
  try {
    return new AcpStdioClient(options);
  } catch (error) {
    return fail(
      502,
      "upstream_failed",
      `AGY ACP failed to start: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function createAcpSession(
  userId: string,
  host: HostRow,
  cwd: string,
  launchOverride?: { command: string; args: string[] },
): Promise<AcpSessionState> {
  ensureHostEnabled(host.config);
  if (!hostSupportsAcp(host)) {
    fail(409, "conflict", "ACP is available only on local and SSH Hosts");
  }
  const launch = launchOverride ?? acpLaunchForHost(host);
  if (!launch) fail(409, "conflict", "AGY ACP is not configured for this Host");
  if (!cwd || !path.isAbsolute(cwd)) {
    fail(409, "path_unverified", "verify a Workspace before creating an ACP session");
  }
  const adapter = openClient({
    host: host.config,
    command: launch.command,
    args: launch.args,
    cwd: host.config.kind === "local" ? cwd : null,
  });
  const earlyUpdates: Record<string, unknown>[] = [];
  let detachEarly = adapter.onMessage((message) => {
    if (message.method === "session/update" && message.params) {
      earlyUpdates.push(message.params);
    }
  });
  try {
    const init = (await adapter.request("initialize", initializeParams(), 20_000)) as Record<
      string,
      unknown
    >;
    const version = Number(init?.protocolVersion);
    if (version !== ACP_PROTOCOL_VERSION) {
      fail(
        502,
        "upstream_failed",
        `ACP protocol version ${String(init?.protocolVersion ?? "unknown")} is not supported`,
      );
    }
    const result = (await adapter.request(
      "session/new",
      { cwd, mcpServers: [] },
      30_000,
    )) as Record<string, unknown>;
    const acpSessionId = text(result?.sessionId);
    if (!acpSessionId) fail(502, "upstream_failed", "ACP agent did not return a session ID");
    const now = Date.now();
    const canonicalId = canonicalSessionId(acpSessionId);
    const state: AcpSessionState = {
      userId,
      hostId: host.id,
      hostName: host.config.name,
      acpSessionId,
      canonicalId,
      cwd,
      title: `AGY · ${basenameOf(cwd)}`,
      status: "idle",
      createdAt: now,
      updatedAt: now,
      turns: [],
      currentTurnId: null,
      usage: null,
      configOptions: [],
      availableCommands: [],
      pendingPermissions: new Map(),
      listeners: new Set(),
      adapter,
      turnCounter: 0,
      toolCallIds: new Set(),
      error: null,
    };
    applyConfigOptions(state, result?.configOptions);
    detachEarly();
    detachEarly = () => {};
    attachSession(state);
    for (const update of earlyUpdates) {
      if (String(update.sessionId ?? "") === acpSessionId) {
        handleSessionUpdate(state, update);
      }
    }
    sessions.set(sessionKey(userId, host.id, canonicalId), state);
    return state;
  } catch (error) {
    detachEarly();
    adapter.close();
    if (error instanceof AcpProviderError) throw error;
    const stderr = adapter.stderrSummary;
    fail(
      502,
      "upstream_failed",
      stderr
        ? `AGY ACP failed to start: ${bounded(stderr, 500)}`
        : `AGY ACP failed to start: ${(error as Error).message}`,
    );
  }
}

export function acpSessionFor(
  userId: string,
  hostId: string,
  sessionId: string,
): AcpSessionState | null {
  const native = sessionId.startsWith(ACP_SESSION_PREFIX)
    ? sessionId.slice(ACP_SESSION_PREFIX.length)
    : sessionId;
  const state =
    sessions.get(sessionKey(userId, hostId, canonicalSessionId(native))) ??
    sessions.get(sessionKey(userId, hostId, sessionId));
  return state ?? null;
}

export function listAcpSessionsForHost(
  userId: string,
  hostId: string,
): AcpSessionState[] {
  return [...sessions.values()]
    .filter((state) => state.userId === userId && state.hostId === hostId)
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

export function acpSessionSummaryForHost(
  userId: string,
  hostId: string,
): Array<SessionSummary & { conversationId: string; usage: AcpUsage | null; numSteps: number }> {
  return listAcpSessionsForHost(userId, hostId).map((state) => ({
    ...sessionSummary(state),
    conversationId: state.acpSessionId,
    usage: state.usage,
    numSteps: state.toolCallIds.size,
    archived: false,
    internal: false,
    dbBytes: 0,
    preview: state.turns.at(-1)?.items.values().next().value?.text ?? "",
    workspace: state.cwd,
    workspaces: [state.cwd],
    nativeProjectId: null,
    projectId: null,
  }));
}

export async function startAcpPrompt(
  userId: string,
  hostId: string,
  canonicalId: string,
  prompt: string,
): Promise<{ ok: true; mode: string; turnId: string }> {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) fail(404, "not_found", "ACP session not found");
  if (!prompt.trim()) fail(400, "validation_failed", "message is empty");
  if (state.status === "running" || state.status === "waiting") {
    fail(409, "conflict", "ACP session is still answering");
  }
  if (!state.adapter.alive) {
    fail(502, "upstream_failed", state.error ?? "ACP agent is not running");
  }
  state.turnCounter += 1;
  const now = Date.now();
  const turnId = `${state.canonicalId}:turn:${state.turnCounter}`;
  const userItemId = `${turnId}:user:${crypto.randomUUID()}`;
  const turn: AcpTurnState = {
    id: turnId,
    status: "running",
    startedAt: now,
    completedAt: null,
    items: new Map([
      [
        userItemId,
        {
          id: userItemId,
          type: "userMessage",
          text: bounded(prompt, MAX_ITEM_TEXT),
          media: [],
          raw: null,
        },
      ],
    ]),
    messageItems: new Map(),
    error: null,
  };
  state.turns.push(turn);
  if (state.turns.length > MAX_TRANSCRIPT_TURNS) state.turns.shift();
  state.currentTurnId = turnId;
  state.updatedAt = now;
  updateStatus(state, "running");
  notify(state, "snapshot", acpSessionSnapshot(state));

  void state.adapter
    .request(
      "session/prompt",
      {
        sessionId: state.acpSessionId,
        prompt: [{ type: "text", text: prompt }],
      },
      PROMPT_TIMEOUT_MS,
    )
    .then((result) => {
      const response =
        result && typeof result === "object"
          ? (result as Record<string, unknown>)
          : {};
      const stopReason = text(response.stopReason) || "end_turn";
      turn.status =
        stopReason === "cancelled"
          ? "cancelled"
          : stopReason === "max_tokens" ||
              stopReason === "max_turn_requests" ||
              stopReason === "refusal"
            ? "failed"
            : "completed";
      turn.completedAt = Date.now();
      turn.error =
        turn.status === "failed" ? `ACP stopped: ${stopReason}` : null;
      state.updatedAt = Date.now();
      state.currentTurnId = null;
      updateStatus(state, turn.status === "failed" ? "error" : "idle");
      pushTurnPatch(state, turn);
    })
    .catch((error: Error) => {
      turn.status = "failed";
      turn.completedAt = Date.now();
      turn.error = bounded(error.message, 2_000);
      state.error = turn.error;
      state.updatedAt = Date.now();
      state.currentTurnId = null;
      updateStatus(state, "error");
      pushTurnPatch(state, turn);
      notify(state, "warning", { message: turn.error });
    });
  return { ok: true, mode: "start", turnId };
}

export function cancelAcpPrompt(
  userId: string,
  hostId: string,
  canonicalId: string,
): { ok: boolean } {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) fail(404, "not_found", "ACP session not found");
  state.adapter.notify("session/cancel", { sessionId: state.acpSessionId });
  for (const pending of state.pendingPermissions.values()) {
    state.adapter.respond(pending.agentRequestId, {
      outcome: { outcome: "cancelled" },
    });
    notify(state, "request-invalidated", { id: pending.requestId });
  }
  state.pendingPermissions.clear();
  const turn = ensureTurn(state);
  if (turn && turn.completedAt === null) {
    turn.status = "cancelled";
    turn.completedAt = Date.now();
    turn.error = null;
    pushTurnPatch(state, turn);
  }
  state.currentTurnId = null;
  state.updatedAt = Date.now();
  updateStatus(state, "idle");
  return { ok: true };
}

export async function setAcpConfigOption(
  userId: string,
  hostId: string,
  canonicalId: string,
  configId: string,
  value: string | boolean,
): Promise<AcpConfigOption[]> {
  const state = acpSessionFor(userId, hostId, canonicalId);
  if (!state) fail(404, "not_found", "ACP session not found");
  const option = state.configOptions.find((entry) => entry.id === configId);
  if (!option) fail(404, "not_found", "ACP config option not found");
  if (option.type === "select" && typeof value !== "string") {
    fail(400, "validation_failed", "ACP select option requires a string value");
  }
  if (option.type === "boolean" && typeof value !== "boolean") {
    fail(400, "validation_failed", "ACP boolean option requires a boolean value");
  }
  if (option.type === "select" && !option.options?.some((entry) => entry.value === value)) {
    fail(400, "validation_failed", "ACP config value is not available");
  }
  const result = (await state.adapter.request(
    "session/set_config_option",
    {
      sessionId: state.acpSessionId,
      configId,
      value,
      ...(option.type === "boolean" ? { type: "boolean" } : {}),
    },
    20_000,
  )) as Record<string, unknown>;
  applyConfigOptions(state, result?.configOptions);
  return state.configOptions;
}

export function subscribeAcpState(
  state: AcpSessionState,
  send: (event: string, data: unknown) => void,
): () => void {
  state.listeners.add(send);
  send("meta", { session: sessionSummary(state) });
  send("snapshot", acpSessionSnapshot(state));
  if (state.usage) send("usage", state.usage);
  send("config", {
    configOptions: state.configOptions,
    availableCommands: state.availableCommands,
  });
  send("request-state", {
    requests: [...state.pendingPermissions.values()].map((pending) => ({
      id: pending.requestId,
      method: "session/request_permission",
      params: {
        threadId: state.canonicalId,
        reason: pending.title,
        toolCallId: pending.toolCallId,
        options: pending.options,
      },
      at: pending.at,
    })),
  });
  return () => state.listeners.delete(send);
}

export function pendingAcpPermissionsFor(
  userId: string,
  hostId: string,
): AcpPendingPermission[] {
  return listAcpSessionsForHost(userId, hostId).flatMap((state) =>
    [...state.pendingPermissions.values()],
  );
}

export function acpPermissionFor(
  userId: string,
  hostId: string,
  requestId: string,
  canonicalSessionId?: string,
): { state: AcpSessionState; pending: AcpPendingPermission } | null {
  for (const state of listAcpSessionsForHost(userId, hostId)) {
    if (canonicalSessionId && state.canonicalId !== canonicalSessionId) continue;
    const pending = state.pendingPermissions.get(requestId);
    if (pending) return { state, pending };
  }
  return null;
}

/**
 * Decisions use the existing workbench vocabulary. ACP's remembered choices are
 * selected only when the agent offered the matching option kind.
 */
export function respondAcpPermission(
  userId: string,
  hostId: string,
  requestId: string,
  decision: string,
  canonicalSessionId?: string,
): "ok" | "stale" {
  const found = acpPermissionFor(userId, hostId, requestId, canonicalSessionId);
  if (!found) return "stale";
  const { state, pending } = found;
  if (decision === "abort") {
    state.adapter.respond(pending.agentRequestId, {
      outcome: { outcome: "cancelled" },
    });
  } else {
    const preferred =
      decision === "approved_for_session"
        ? ["allow_always", "allow_once"]
        : decision === "approved"
          ? ["allow_once", "allow_always"]
          : decision === "denied"
            ? ["reject_once", "reject_always"]
            : [];
    const selected =
      preferred
        .map((kind) => pending.options.find((option) => option.kind === kind))
        .find(Boolean) ?? null;
    if (!selected) {
      fail(409, "conflict", "ACP did not offer a compatible permission option");
    }
    state.adapter.respond(pending.agentRequestId, {
      outcome: { outcome: "selected", optionId: selected.optionId },
    });
  }
  state.pendingPermissions.delete(requestId);
  state.updatedAt = Date.now();
  notify(state, "request-invalidated", { id: requestId });
  if (state.pendingPermissions.size === 0 && state.status === "waiting") {
    updateStatus(state, "running");
  }
  return "ok";
}

export function closeAllAcpSessions(): void {
  for (const state of sessions.values()) {
    state.adapter.close();
    state.listeners.clear();
  }
  sessions.clear();
}
