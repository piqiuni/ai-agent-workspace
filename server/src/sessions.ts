import type { HostConnection } from "./rpc/host-connection.js";
import { loadRollout } from "./rolloutCache.js";
import { withoutHarnessContext } from "./chatProjection.js";
import type { SessionLiveOwner, SessionOwnership } from "./contracts.js";
import { BoundedCache } from "./boundedCache.js";

export type SessionStatus = "running" | "waiting" | "idle" | "error" | "unknown";

export interface MediaRef {
  kind: "image" | "video" | "audio" | "file";
  url: string;
  /** Opaque hub token; the only way to read this reference. */
  media?: string;
  /** Verified Workspace scope, when the Hub minted a scoped reference. */
  workspaceId?: string | null;
  path?: string;
  mime?: string;
  name?: string;
  bytes?: number;
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string | null;
  nativeProjectId: string | null;
  /** @deprecated Provider-native project ID; use nativeProjectId. */
  projectId: string | null;
  source: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  status: SessionStatus;
  model: string | null;
  reasoningEffort: string | null;
  preview: string | null;
  liveOwner: SessionLiveOwner;
  ownership: SessionOwnership;
  rolloutPath: string | null;
  lastTurnStatus?: string | null;
}

export interface TranscriptItem {
  id: string;
  type: string;
  text: string | null;
  media: MediaRef[];
  /** Normalized tool-call data. Never a user or assistant message. */
  tool?: ToolCallInfo;
  raw: unknown;
}

export interface ToolCallInfo {
  type: string;
  name: string | null;
  namespace: string | null;
  callId: string | null;
  status: string | null;
  arguments: unknown;
  argumentsText: string | null;
  command: string | null;
  cwd: string | null;
  exitCode: number | null;
  durationMs: number | null;
  output: string | null;
  stdout: string | null;
  stderr: string | null;
  error: string | null;
  /** Namespaced tool names discovered by tool_search_output. */
  tools: string[] | null;
  truncated: boolean;
}

export interface TranscriptTurn {
  id: string;
  status: string;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  items: TranscriptItem[];
  error: string | null;
}

const MEDIA_EXTENSIONS: Record<string, MediaRef["kind"] & string> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  bmp: "image",
  svg: "image",
  avif: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  mkv: "video",
  mp3: "audio",
  wav: "audio",
  m4a: "audio",
  ogg: "audio",
  flac: "audio",
  pdf: "file",
};

export const MEDIA_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  pdf: "application/pdf",
};

export function extensionOf(value: string): string {
  const match = /\.([A-Za-z0-9]{1,5})(?:[?#].*)?$/.exec(value.trim());
  return match ? match[1]!.toLowerCase() : "";
}

export function mediaKindOf(value: string): MediaRef["kind"] | null {
  const kind = MEDIA_EXTENSIONS[extensionOf(value)];
  return kind ?? null;
}

function mediaUrl(hostId: string, mediaPath: string, cwd?: string | null): string {
  const params = new URLSearchParams({ path: mediaPath, legacy: "1" });
  if (cwd) params.set("cwd", cwd);
  return `/api/hosts/${encodeURIComponent(hostId)}/media?${params.toString()}`;
}

function looksLikePath(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/|~\/|file:\/\/)/.test(value.trim());
}

function collectMedia(value: unknown, hostId: string, cwd: string | null, out: MediaRef[], depth = 0): void {
  if (depth > 6 || value == null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;

    // Tool output often carries several paths in one string, or a shell command
    // with the produced file at the end. Treating the whole blob as one path
    // produced URLs with newlines and 404 cards in the UI.
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 1) {
      for (const line of lines) collectMedia(line, hostId, cwd, out, depth + 1);
      return;
    }

    const kind = mediaKindOf(trimmed);
    if (kind) {
      if (/^https?:\/\//i.test(trimmed)) {
        out.push({ kind, url: trimmed, name: trimmed.split("/").pop() ?? trimmed, mime: MEDIA_MIME[extensionOf(trimmed)] });
        return;
      }
      const path = trimmed.startsWith("file://") ? trimmed.slice(7) : trimmed;
      if (path.startsWith("//")) return;
      if (!looksLikePath(path) && !path.startsWith(".")) return;
      const mime = MEDIA_MIME[extensionOf(path)];
      const name = path.split(/[\\/]/).pop() ?? path;
      out.push({
        kind,
        url: mediaUrl(hostId, path, cwd),
        path,
        name,
        mime,
      });
      return;
    }

    if (trimmed.length < 8000) {
      for (const token of trimmed.match(MEDIA_PATH_TOKEN) ?? []) {
        collectMedia(token, hostId, cwd, out, depth + 1);
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectMedia(entry, hostId, cwd, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      collectMedia(entry, hostId, cwd, out, depth + 1);
    }
  }
}

const MEDIA_PATH_TOKEN =
  /(?<![A-Za-z0-9+.:/-])(?:[A-Za-z]:[\\/]|\/|~\/|\.{1,2}\/)[^\s"'`<>|]+?\.(?:png|jpe?g|gif|webp|bmp|svg|avif|mp4|webm|mov|m4v|mkv|mp3|wav|m4a|ogg|flac|pdf)/gi;

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (typeof entry === "string") parts.push(entry);
      else if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
        else if (typeof record.content === "string") parts.push(record.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/** `function_call` -> `functionCall`, `CommandExecution` -> `commandExecution`. */
function normalizeItemType(type: string): string {
  if (!type) return "unknown";
  const camel = type.replace(/_([A-Za-z0-9])/g, (_, char: string) => char.toUpperCase());
  return `${camel.charAt(0).toLowerCase()}${camel.slice(1)}`;
}

export const TOOL_OUTPUT_LIMIT = 16 * 1024;

const TOOL_CALL_TYPES = new Set([
  "functionCall",
  "customToolCall",
  "webSearchCall",
  "toolSearchCall",
]);

const TOOL_OUTPUT_TYPES = new Set([
  "functionCallOutput",
  "customToolCallOutput",
  "toolSearchOutput",
]);

const TOOL_ITEM_TYPES = new Set([
  ...TOOL_CALL_TYPES,
  ...TOOL_OUTPUT_TYPES,
  "commandExecution",
  "mcpToolCall",
  "webSearch",
]);

export function isToolItemType(type: string): boolean {
  return TOOL_ITEM_TYPES.has(type);
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function boundText(value: string, limit = TOOL_OUTPUT_LIMIT): { text: string; truncated: boolean } {
  if (value.length <= limit) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, limit)}\n\n[truncated ${value.length - limit} chars of ${value.length}]`,
    truncated: true,
  };
}

function serializeForTool(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

/** function_call_output.output is either a string or content parts. */
function toolOutputText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      if (typeof entry === "string") {
        parts.push(entry);
        continue;
      }
      const record = recordOf(entry);
      if (!record) continue;
      const text =
        stringOf(record.text) ??
        stringOf(record.output_text) ??
        stringOf(record.content) ??
        serializeForTool(record);
      if (text) parts.push(text);
    }
    return parts.join("\n");
  }
  const record = recordOf(value);
  if (record) {
    const nested = record.content ?? record.output;
    if (nested !== undefined && nested !== value) {
      const text = toolOutputText(nested);
      if (text) return text;
    }
  }
  return serializeForTool(value);
}

function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function commandOf(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value)) {
    const parts = value.map((entry) => String(entry));
    return parts.length > 0 ? parts.join(" ") : null;
  }
  return null;
}

function normalizeCwd(value: unknown): string | null {
  const text = stringOf(value);
  if (!text) return null;
  if (!text.startsWith("file://")) return text;
  try {
    const url = new URL(text);
    return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, "$1");
  } catch {
    return text;
  }
}

/** Drop the exec wrapper lines so the preview starts at actual stdout. */
function outputBody(text: string): string {
  const marker = text.search(/\r?\nOutput:\r?\n/);
  return marker >= 0 ? text.slice(text.indexOf("\n", marker + 1) + 1) : text;
}

function exitCodeOfOutput(text: string): number | null {
  const match =
    /Process exited with code (-?\d+)/i.exec(text) ??
    /exit(?:ed)?\s+(?:with\s+)?code\s*[:=]?\s*(-?\d+)/i.exec(text);
  return match ? Number(match[1]) : null;
}

function durationOfOutput(text: string): number | null {
  const match = /Wall time:\s*([\d.]+)\s*seconds/i.exec(text);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

function durationOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  const record = recordOf(value);
  if (record) {
    const seconds = Number(record.secs ?? record.seconds);
    const nanos = Number(record.nanos ?? 0);
    if (Number.isFinite(seconds)) return Math.round(seconds * 1000 + nanos / 1_000_000);
  }
  return null;
}

function toolSearchTools(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    const record = recordOf(entry);
    if (!record) continue;
    const name = stringOf(record.name);
    if (record.type === "namespace" && Array.isArray(record.tools)) {
      for (const tool of record.tools) {
        const toolName = stringOf(recordOf(tool)?.name);
        if (name && toolName) names.push(`${name}.${toolName}`);
      }
    } else if (name) {
      names.push(name);
    }
  }
  return names.length > 0 ? names : null;
}

function toolInfoOf(record: Record<string, unknown>, type: string): ToolCallInfo | null {
  if (!isToolItemType(type)) return null;

  const callId =
    stringOf(record.call_id) ?? stringOf(record.callId) ?? (stringOf(record.id) || null);
  const rawOutput =
    record.output ?? record.result ?? record.aggregated_output ?? record.aggregatedOutput;
  const output = toolOutputText(rawOutput);
  const boundedOutput = boundText(output);
  const rawArguments =
    type === "customToolCall"
      ? record.input
      : type === "webSearchCall" || type === "webSearch"
        ? record.action ?? record.query
        : record.arguments ?? record.args;
  const parsedArguments = parseToolArguments(rawArguments);
  const argumentRecord = recordOf(parsedArguments);
  const command =
    type === "commandExecution"
      ? commandOf(record.command ?? record.cmd)
      : commandOf(argumentRecord?.cmd ?? argumentRecord?.command ?? record.command);
  const argumentsText = boundText(serializeForTool(parsedArguments));
  const exitCode =
    typeof record.exitCode === "number"
      ? record.exitCode
      : typeof record.exit_code === "number"
        ? record.exit_code
        : exitCodeOfOutput(output);
  const durationMs =
    typeof record.durationMs === "number"
      ? Math.round(record.durationMs)
      : durationOf(record.duration) ?? durationOfOutput(output);
  const status = stringOf(record.status);
  const name =
    stringOf(record.name) ??
    stringOf(record.tool) ??
    (type === "webSearch" || type === "webSearchCall" ? "web_search" : null);
  const namespace = stringOf(record.namespace) ?? stringOf(record.server);
  const cwd =
    normalizeCwd(record.cwd) ??
    normalizeCwd(argumentRecord?.cwd) ??
    normalizeCwd(argumentRecord?.workdir);
  const stdout =
    type === "functionCallOutput" || type === "commandExecution"
      ? boundText(outputBody(output)).text
      : stringOf(record.stdout);
  const stderr = stringOf(record.stderr);
  const errorValue = record.error;
  const error =
    errorValue === undefined || errorValue === null
      ? null
      : boundText(
          typeof errorValue === "string"
            ? errorValue
            : serializeForTool(recordOf(errorValue)?.message ?? errorValue),
        ).text;

  return {
    type,
    name,
    namespace,
    callId,
    status,
    arguments: parsedArguments,
    argumentsText: argumentsText.text,
    command,
    cwd,
    exitCode,
    durationMs,
    output: boundedOutput.text || null,
    stdout,
    stderr,
    error,
    tools: toolSearchTools(record.tools),
    truncated: boundedOutput.truncated || argumentsText.truncated,
  };
}

export function mapItem(raw: unknown, hostId: string, cwd: string | null): TranscriptItem {
  const record = (raw ?? {}) as Record<string, unknown>;
  const type = normalizeItemType(String(record.type ?? "unknown"));
  const collected: MediaRef[] = [];
  collectMedia(record, hostId, cwd, collected);
  const seen = new Set<string>();
  const media = collected.filter((entry) => {
    if (seen.has(entry.url)) return false;
    seen.add(entry.url);
    return true;
  });

  const tool = toolInfoOf(record, type);
  let text: string | null = null;
  if (type === "agentMessage" || type === "userMessage" || type === "reasoning") {
    text = textOfContent(record.content) || (typeof record.text === "string" ? record.text : null);
    if (!text && Array.isArray(record.summary_text)) text = record.summary_text.join("\n");
  } else if (type === "commandExecution") {
    const command = record.command;
    text = Array.isArray(command) ? command.map(String).join(" ") : String(command ?? "");
  } else if (type === "webSearch") {
    text = String((record.action as Record<string, unknown> | undefined)?.query ?? record.query ?? "");
  } else if (type === "mcpToolCall") {
    text = `${String(record.server ?? "")} · ${String(record.tool ?? "")}`;
  } else if (TOOL_CALL_TYPES.has(type)) {
    // The summary stays a short label; tool output is never message text.
    text = tool?.command ?? tool?.name ?? type;
  } else if (typeof record.text === "string") {
    text = record.text;
  }

  return {
    id: String(record.id ?? `${type}-${Math.random().toString(36).slice(2)}`),
    type,
    text,
    media,
    tool: tool ?? undefined,
    raw,
  };
}

const TOOL_TYPE_PRIORITY: Record<string, number> = {
  functionCall: 40,
  customToolCall: 40,
  webSearchCall: 40,
  toolSearchCall: 40,
  mcpToolCall: 30,
  commandExecution: 20,
  webSearch: 20,
  functionCallOutput: 10,
  customToolCallOutput: 10,
  toolSearchOutput: 10,
};

function toolPriority(type: string): number {
  return TOOL_TYPE_PRIORITY[type] ?? 0;
}

export function mergeToolInfo(target: ToolCallInfo, source: ToolCallInfo): ToolCallInfo {
  const status =
    target.status === null ||
    /in[\s_-]?progress|running|pending|wait/i.test(target.status)
      ? source.status ?? target.status
      : target.status;
  return {
    type: target.type,
    name: target.name?.trim() ? target.name : source.name,
    namespace: target.namespace?.trim() ? target.namespace : source.namespace,
    callId: target.callId ?? source.callId,
    status,
    arguments:
      target.arguments === undefined || target.arguments === null
        ? source.arguments
        : target.arguments,
    argumentsText: target.argumentsText?.trim()
      ? target.argumentsText
      : source.argumentsText,
    command: target.command?.trim() ? target.command : source.command,
    cwd: target.cwd?.trim() ? target.cwd : source.cwd,
    exitCode: target.exitCode ?? source.exitCode,
    durationMs: target.durationMs ?? source.durationMs,
    output: source.output ?? target.output,
    stdout: source.stdout ?? target.stdout,
    stderr: source.stderr ?? target.stderr,
    error: source.error ?? target.error,
    tools: source.tools ?? target.tools,
    truncated: target.truncated || source.truncated,
  };
}

function mergeToolItem(target: TranscriptItem, source: TranscriptItem): void {
  const merged = target.tool && source.tool
    ? mergeToolInfo(target.tool, source.tool)
    : target.tool ?? source.tool;
  if (merged) target.tool = merged;
  if (toolPriority(source.type) > toolPriority(target.type)) {
    target.type = source.type;
    target.text = source.text;
    target.raw = source.raw;
  }
  if (target.media.length === 0 && source.media.length > 0) target.media = source.media;
}

/**
 * Fold a tool output (and any duplicate app-server item such as
 * CommandExecution/McpToolCall) into the originating call. Output-only items
 * stay visible if their call is outside the requested window.
 */
export function pairToolCalls(items: TranscriptItem[]): TranscriptItem[] {
  const byCallId = new Map<string, TranscriptItem>();
  const absorbed = new Set<TranscriptItem>();
  for (const item of items) {
    const callId = item.tool?.callId;
    if (!callId) continue;
    const existing = byCallId.get(callId);
    if (!existing) {
      byCallId.set(callId, item);
      continue;
    }
    mergeToolItem(existing, item);
    absorbed.add(item);
  }
  return items.filter((item) => !absorbed.has(item));
}

/** Incremental counterpart of pairToolCalls for the rollout tail scanner. */
export function upsertToolItem(items: TranscriptItem[], mapped: TranscriptItem): void {
  const callId = mapped.tool?.callId;
  if (callId) {
    const existing = items.find((item) => item.tool?.callId === callId);
    if (existing) {
      mergeToolItem(existing, mapped);
      return;
    }
  }
  if (items.some((item) => item.id === mapped.id)) return;
  items.push(mapped);
}

export function mapTurn(raw: unknown, hostId: string, cwd: string | null): TranscriptTurn {
  const record = (raw ?? {}) as Record<string, unknown>;
  const items = Array.isArray(record.items) ? record.items : [];
  const startedAt = normalizeEpoch(record.startedAt);
  const completedAt = normalizeEpoch(record.completedAt);
  return {
    id: String(record.id ?? ""),
    status: String(record.status ?? "unknown"),
    startedAt,
    completedAt,
    durationMs: Number.isFinite(Number(record.durationMs)) ? Number(record.durationMs) : null,
    items: pairToolCalls(withoutHarnessContext(items).map((item) => mapItem(item, hostId, cwd))),
    error: record.error ? String((record.error as Record<string, unknown>).message ?? record.error) : null,
  };
}

function secondsToMs(value: unknown): number | null {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds > 1e11 ? seconds : Math.round(seconds * 1000);
}

/** The protocol mixes epoch seconds (threads) and epoch milliseconds (turns). */
export function normalizeEpoch(value: unknown): number | null {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return raw >= 1e11 ? Math.round(raw) : Math.round(raw * 1000);
}

export function normalizeStatus(value: unknown): SessionStatus {
  const text = JSON.stringify(value ?? "").toLowerCase();
  if (/wait|approval|pending/.test(text)) return "waiting";
  if (/error|fail/.test(text)) return "error";
  if (/active|running|inprogress/.test(text)) return "running";
  if (/idle|notloaded|completed/.test(text)) return "idle";
  return "unknown";
}

export function mapThread(raw: unknown): SessionSummary {
  const record = (raw ?? {}) as Record<string, unknown>;
  const preview = typeof record.preview === "string" ? record.preview : null;
  const nativeProjectId =
    typeof record.nativeProjectId === "string" && record.nativeProjectId
      ? record.nativeProjectId
      : typeof record.projectId === "string" && record.projectId
        ? record.projectId
        : null;
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const title = name || (preview ? preview.split("\n")[0]!.slice(0, 120) : "Untitled session");
  return {
    id: String(record.id ?? record.sessionId ?? ""),
    title: title || "Untitled session",
    cwd: typeof record.cwd === "string" ? record.cwd : null,
    nativeProjectId,
    projectId: nativeProjectId,
    source: typeof record.source === "string" ? record.source : null,
    updatedAt: secondsToMs(record.updatedAt ?? record.recencyAt),
    createdAt: secondsToMs(record.createdAt),
    status: normalizeStatus(record.status),
    model: typeof record.model === "string" ? record.model : null,
    reasoningEffort:
      typeof record.reasoningEffort === "string" ? record.reasoningEffort : null,
    preview,
    liveOwner: null,
    ownership: "unknown",
    rolloutPath: typeof record.path === "string" ? record.path : null,
  };
}

export interface ListOptions {
  limit?: number;
  cursor?: string | null;
  search?: string | null;
  requestTimeoutMs?: number;
  ownershipTimeoutMs?: number;
}

const SUMMARY_CACHE_ENTRIES = 512;
const summaryCache = new BoundedCache<string, SessionSummary>({
  maxEntries: SUMMARY_CACHE_ENTRIES,
});

function rememberSummary(hostId: string, threadId: string, summary: SessionSummary): void {
  summaryCache.set(`${hostId}:${threadId}`, summary);
}

export function cachedSummary(hostId: string, threadId: string): SessionSummary | null {
  return summaryCache.get(`${hostId}:${threadId}`) ?? null;
}

export async function listSessions(
  connection: HostConnection,
  options: ListOptions,
): Promise<{ sessions: SessionSummary[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Number(options.limit || 60), 1), 200);
  const result = await connection.request<{ data?: unknown[]; nextCursor?: string | null }>(
    "thread/list",
    {
      limit,
      cursor: options.cursor ?? null,
      sortKey: "updated_at",
      sortDirection: "desc",
      useStateDbOnly: false,
      searchTerm: options.search?.trim() || null,
    },
    options.requestTimeoutMs ?? 90_000,
  );
  const rows = Array.isArray(result?.data) ? result.data : [];
  const sessions = rows.map(mapThread).filter((session) => session.id);
  for (const session of sessions) {
    const known = cachedSession(connection.host.id, session.id);
    session.lastTurnStatus = known?.turns.at(-1)?.status ?? null;
    rememberSummary(connection.host.id, session.id, session);
  }
  if (connection.host.config.kind !== "agent") {
    try {
      const loaded = await connection.request<{ data?: unknown[] }>(
        "thread/loaded/list",
        {},
        options.ownershipTimeoutMs ?? 10_000,
      );
      const loadedIds = new Set((loaded.data ?? []).map((id) => String(id)));
      for (const session of sessions) {
        if (loadedIds.has(session.id)) {
          session.liveOwner = "hub";
          session.ownership = "hub-owned";
        }
      }
    } catch {
      /* the loaded list is only an ownership hint */
    }
  }
  return { sessions, nextCursor: result?.nextCursor ?? null };
}

export interface SessionReadResult {
  session: SessionSummary;
  turns: TranscriptTurn[];
  nextCursor: string | null;
  warning: string | null;
  /** Rollout content revision; SSE uses it to skip unchanged snapshots. */
  version?: string;
  /**
   * Latest rollout token_count sample. `steps` is the number of tool calls
   * observed in the bounded rollout scan, not a fabricated session total.
   */
  usage?: SessionUsage | null;
}

export interface SessionUsage {
  /** Latest turn context usage (`last_token_usage.input_tokens`). */
  used: number | null;
  /** Highest latest-turn context usage observed in this rollout scan. */
  peakUsed?: number | null;
  /** Model context window (`model_context_window`). */
  size: number | null;
  /** Cumulative session tokens (`total_token_usage.total_tokens`). */
  totalTokens: number | null;
  /** Tool/function calls observed in the bounded rollout scan. */
  steps: number;
  /** Rollout timestamp of the newest token_count sample, epoch milliseconds. */
  sampledAt: number | null;
}

export interface FileHit {
  path: string;
  root: string;
  name: string;
}

/** File mentions for the composer. The app-server owns the workspace index, so
 * this works for ssh and agent hosts without a second copy of the repo here. */
export async function searchFiles(
  connection: HostConnection,
  roots: string[],
  query: string,
  limit = 40,
): Promise<FileHit[]> {
  const cleaned = roots.filter(Boolean);
  if (cleaned.length === 0) return [];
  const result = await connection.request<{ files?: unknown[] }>(
    "fuzzyFileSearch",
    { query, roots: cleaned, limit: Math.min(Math.max(limit, 1), 100) },
    12_000,
  );
  const hits: FileHit[] = [];
  for (const entry of result.files ?? []) {
    const record = (entry ?? {}) as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : "";
    if (!path) continue;
    if (/(^|\/)\.git(\/|$)/.test(path) || /(^|\/)node_modules(\/|$)/.test(path)) continue;
    hits.push({
      path,
      root: typeof record.root === "string" ? record.root : cleaned[0]!,
      name: typeof record.file_name === "string" ? record.file_name : path.split("/").pop() ?? path,
    });
    if (hits.length >= limit) break;
  }
  return hits;
}

const sessionCache = new Map<
  string,
  { at: number; value: SessionReadResult; version?: string }
>();
const MAX_SESSION_CACHE_ENTRIES = 64;

function rememberSession(
  key: string,
  entry: { at: number; value: SessionReadResult; version?: string },
): void {
  sessionCache.set(key, entry);
  while (sessionCache.size > MAX_SESSION_CACHE_ENTRIES) {
    const oldest = [...sessionCache.entries()].sort(
      (left, right) => left[1].at - right[1].at,
    )[0];
    if (!oldest) break;
    sessionCache.delete(oldest[0]);
  }
}

export function cachedSession(hostId: string, threadId: string): SessionReadResult | null {
  return sessionCache.get(`${hostId}:${threadId}`)?.value ?? null;
}

export async function readSession(
  connection: HostConnection,
  hostId: string,
  threadId: string,
  options: {
    turns?: number;
    live?: boolean;
    timelineLimit?: number;
    fresh?: boolean;
    session?: SessionSummary | null;
  } = {},
): Promise<SessionReadResult> {
  const startedAt = Date.now();
  const cacheKey = `${hostId}:${threadId}`;
  const cached = sessionCache.get(cacheKey);
  if (!options.fresh && cached && Date.now() - cached.at < (options.live ? 2500 : 60_000)) {
    return cached.value;
  }

  const limit = Math.min(Math.max(Number(options.turns || 20), 1), 100);
  let warning: string | null = null;
  const suppliedSummary = options.session ?? null;
  const known = suppliedSummary ?? cachedSummary(hostId, threadId);
  // SSE already owns the thread summary: a fresh transcript poll must not pay
  // another thread/read on every tick. An API `fresh=1` without a supplied
  // summary still refreshes metadata.
  let session =
    suppliedSummary ? { ...suppliedSummary } : !options.fresh && known ? { ...known } : null;
  let rolloutPath = session?.rolloutPath ?? "";

  // The header arrives first on the SSE path, so it is not read twice. A
  // desktop-owned thread is often not loaded in the private app-server, where
  // thread/read fails with "thread not loaded"; the list summary and the
  // rollout timeline are enough to keep the console readable.
  if (!session) {
    try {
      const read = await connection.request<{ thread?: unknown }>("thread/read", { threadId }, 20_000);
      session = mapThread(read?.thread);
      rolloutPath = session.rolloutPath ?? "";
      rememberSummary(hostId, threadId, session);
    } catch (error) {
      warning = (error as Error).message;
      if (!session) {
        session = known ? { ...known } : {
          id: threadId,
          title: "Untitled session",
          cwd: null,
          nativeProjectId: null,
          projectId: null,
          source: null,
          updatedAt: null,
          createdAt: null,
          status: "unknown",
          model: null,
          reasoningEffort: null,
          preview: null,
          liveOwner: null,
          ownership: "unknown",
          rolloutPath: null,
        };
      }
      rolloutPath = session.rolloutPath ?? "";
    }
  }

  // The rollout file is the fastest source: the cache stats it in one hop and
  // parses only appended records, while thread/timeline/list re-scans the
  // whole thread inside the app-server (11s on long threads).
  let mapped: TranscriptTurn[] = [];
  let source = "empty";
  let version: string | undefined;
  let usage: SessionUsage | null = null;
  if (rolloutPath) {
    try {
      const loaded = await loadRollout(connection, hostId, threadId, rolloutPath, {
        turns: limit,
        cwd: session.cwd,
      });
      version = loaded.version;
      usage = loaded.usage;
      if (loaded.running) session.status = "running";
      else if (session.status === "running") session.status = "idle";
      mapped = loaded.turns.slice(-limit).map((turn) => ({
        id: turn.id,
        status: turn.status,
        startedAt: turn.startedAt,
        completedAt: turn.completedAt,
        durationMs:
          turn.startedAt && turn.completedAt
            ? Math.max(0, turn.completedAt - turn.startedAt)
            : null,
        items: turn.items,
        error: null,
      }));
      if (mapped.length) source = "rollout";
    } catch (error) {
      warning = warning ?? (error as Error).message;
    }
  }

  if (mapped.length === 0) {
    source = "timeline";
    const timeline = await connection
      .request<{
        data?: Array<{
          type?: string;
          turnId?: string;
          item?: unknown;
          status?: string;
          error?: unknown;
          startedAt?: unknown;
          completedAt?: unknown;
          durationMs?: unknown;
        }>;
      }>(
        "thread/timeline/list",
        { threadId, limit: options.timelineLimit ?? Math.max(limit * 250, 1500) },
        20_000,
      )
      .catch(() => null);

    const turnOrder: string[] = [];
    const itemsByTurn = new Map<string, unknown[]>();
    const metaByTurn = new Map<
      string,
      {
        status?: string;
        startedAt?: number | null;
        completedAt?: number | null;
        durationMs?: number | null;
        error?: string | null;
      }
    >();
    for (const entry of timeline?.data ?? []) {
      const turnId = String(entry?.turnId ?? "");
      if (!turnId) continue;
      if (!turnOrder.includes(turnId)) turnOrder.push(turnId);
      if (entry.type === "item" && entry.item) {
        const bucket = itemsByTurn.get(turnId) ?? [];
        bucket.push(entry.item);
        itemsByTurn.set(turnId, bucket);
        continue;
      }
      if (entry.type === "turnStarted" || entry.type === "turnCompleted") {
        const meta = metaByTurn.get(turnId) ?? {};
        if (entry.type === "turnStarted") meta.startedAt = normalizeEpoch(entry.startedAt);
        else {
          meta.status = String(entry.status ?? "completed");
          meta.completedAt = normalizeEpoch(entry.completedAt);
          meta.durationMs = Number.isFinite(Number(entry.durationMs))
            ? Number(entry.durationMs)
            : null;
          const failure = entry.error as Record<string, unknown> | undefined;
          meta.error = entry.error ? String(failure?.message ?? entry.error) : null;
          if (entry.startedAt) meta.startedAt = normalizeEpoch(entry.startedAt);
        }
        metaByTurn.set(turnId, meta);
      }
    }

    mapped = turnOrder.map((id) => {
      const items = withoutHarnessContext(itemsByTurn.get(id) ?? []);
      const meta = metaByTurn.get(id) ?? {};
      const first = items[0] as Record<string, unknown> | undefined;
      const startedAt =
        meta.startedAt ?? normalizeEpoch(first?.startedAtMs) ?? normalizeEpoch(first?.completedAtMs);
      return {
        id,
        status: meta.status ?? "completed",
        startedAt,
        completedAt: meta.completedAt ?? null,
        durationMs: meta.durationMs ?? null,
        items: pairToolCalls(items.map((item) => mapItem(item, hostId, session.cwd))),
        error: meta.error ?? null,
      };
    });

    if (mapped.length === 0) {
      try {
        const turns = await connection.request<{ data?: unknown[] }>(
          "thread/turns/list",
          { threadId, limit, sortDirection: "desc", itemsView: "summary" },
          8_000,
        );
        mapped = (turns.data ?? []).map((turn) => mapTurn(turn, hostId, session.cwd)).reverse();
        if (mapped.length) source = "turns";
      } catch {
        warning = "transcript unavailable for this thread";
      }
    }
  }

  const newest = mapped.at(-1);
  if (newest && /inprogress|running|active/i.test(newest.status)) session.status = "running";
  // Timeline has no rollout revision; SSE must fall back to signature dedupe.
  if (source !== "rollout") version = undefined;

  // rolloutCache logs only an actual parse; a cached poll stays quiet.
  if (source !== "rollout") {
    process.stdout.write(
      `[session] ${threadId.slice(0, 8)} source=${source} turns=${mapped.length} ` +
        `items=${mapped.reduce((total, turn) => total + turn.items.length, 0)} ` +
        `${Date.now() - startedAt}ms\n`,
    );
  }

  const cachedSummaryEntry = summaryCache.get(`${hostId}:${threadId}`);
  if (cachedSummaryEntry) cachedSummaryEntry.lastTurnStatus = mapped.at(-1)?.status ?? null;

  const value: SessionReadResult = {
    session,
    turns: mapped,
    nextCursor: null,
    warning,
    version,
    usage,
  };
  rememberSession(cacheKey, { at: Date.now(), value, version });
  return value;
}
