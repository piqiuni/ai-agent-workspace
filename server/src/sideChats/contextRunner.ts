import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { db as coreDb } from "../db/core.js";
import { listHosts, type HostRow } from "../db.js";
import { SqliteModelEndpointRepository } from "../db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../db/modelGatewaySchema.js";
import { VaultEndpointResolver, type AddressLookup } from "../modelGateway/chat/endpointResolver.js";
import { ModelProtocolAdapterRouter } from "../modelGateway/chat/modelProtocolAdapter.js";
import { NativeProtocolModelAdapter } from "../modelGateway/providers/nativeProtocolAdapter.js";
import { OpenAICompatibleAdapter } from "../modelGateway/providers/openaiCompatible.js";
import type { CanonicalChatRequest, CanonicalModelEvent } from "../modelGateway/providers/openaiCompatibleTypes.js";
import { parseClaudeStreamJsonLine } from "../providers/claude/streamParser.js";
import { buildLocalClaudeResumeCommand, type LocalClaudeSpawnFn } from "../providers/claude/resumeTypes.js";
import { terminateProcessTree } from "../providers/processTree.js";
import { prepareWindowsSpawn } from "../providers/windowsShim.js";
import { listSafeDirectModelEndpoints } from "../recap/directModelConfig.js";
import { redactSensitiveText, redactTranscriptTurns } from "../sessions/redaction.js";
import { createDefaultTranscriptReader, TranscriptReaderError } from "../sessions/transcriptReader.js";
import { normalizeTurns, readDirectModelChat } from "../sessions/transcriptReaderAdapters.js";
import type { UnifiedSessionProvider, UnifiedTranscriptReader } from "../sessions/transcriptReaderTypes.js";
import {
  SideChatError,
  type SideChatDirectModelSelection,
  type SideChatExecutionMode,
  type SideChatPermission,
  type SideChatStreamMessage,
} from "../sideChatContract.js";
import { SIDE_CHAT_POLICY, SIDE_CHAT_RW_FIX_POLICY, type SideChatStreamListener } from "./nativeDispatch.js";

const MAX_CONTEXT_SESSIONS = 128;
const CONTEXT_SESSION_TTL_MS = 30 * 60_000;
const MAX_CONTEXT_SNAPSHOT_CHARS = 24_000;
const MAX_CONTEXT_MESSAGES = 40;
const DEFAULT_CONTEXT_TURNS = 40;

export interface ContextRunnerRuntime {
  database?: DatabaseSync;
  transcriptReader?: UnifiedTranscriptReader;
  streamChatFn?: (request: CanonicalChatRequest) => AsyncIterable<CanonicalModelEvent>;
  claudeSpawnFn?: LocalClaudeSpawnFn;
  claudeBinaryOverride?: string | null;
  lookup?: AddressLookup;
  getMasterSecret?: () => Buffer;
  now?: number;
  nowFn?: () => number;
}

export interface BtwContextSession {
  relationId: string;
  userId: string;
  parentConversationId: string;
  hostId: string;
  parentProvider: string;
  parentTitle: string;
  executionMode: Exclude<SideChatExecutionMode, "native">;
  fallbackReason: string | null;
  directModel: SideChatDirectModelSelection | null;
  contextSnapshot: string;
  contextTurnCount: number;
  cliHost: HostRow | null;
  cliModel: string | null;
  permission: SideChatPermission;
  messages: SideChatStreamMessage[];
  status: "idle" | "running" | "error" | "closed";
  activeAbort: AbortController | null;
  activeChildKill: (() => void) | null;
  listeners: Set<SideChatStreamListener>;
  createdAt: number;
  updatedAt: number;
}

const contextSessions = new Map<string, BtwContextSession>();

function keyOf(userId: string, relationId: string): string {
  return `${userId}:${relationId}`;
}

function pruneSessions(now = Date.now()): void {
  for (const [key, session] of contextSessions) {
    if (now - session.updatedAt > CONTEXT_SESSION_TTL_MS && session.status !== "running") {
      session.activeAbort?.abort();
      session.activeChildKill?.();
      session.listeners.clear();
      contextSessions.delete(key);
    }
  }
  while (contextSessions.size > MAX_CONTEXT_SESSIONS) {
    const oldestKey = contextSessions.keys().next().value;
    if (!oldestKey) break;
    const oldest = contextSessions.get(oldestKey);
    if (oldest) {
      oldest.activeAbort?.abort();
      oldest.activeChildKill?.();
      oldest.listeners.clear();
    }
    contextSessions.delete(oldestKey);
  }
}

function emit(session: BtwContextSession, event: string, data: unknown): void {
  session.updatedAt = Date.now();
  for (const listener of session.listeners) {
    try {
      listener(event, data);
    } catch {
      /* ignore disconnected listener */
    }
  }
}

function pushMessage(session: BtwContextSession, message: SideChatStreamMessage): void {
  session.messages.push(message);
  if (session.messages.length > MAX_CONTEXT_MESSAGES) {
    session.messages.splice(0, session.messages.length - MAX_CONTEXT_MESSAGES);
  }
}

function formatTranscriptSnapshot(
  title: string,
  provider: string,
  turns: ReadonlyArray<{
    items: ReadonlyArray<{ role?: string; type: string; text?: string }>;
  }>,
): string {
  const safeTitle = redactSensitiveText(title || "parent conversation", 160);
  const lines: string[] = [];
  let total = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    const turnLines: string[] = [];
    for (const item of turn.items) {
      if (typeof item.text !== "string" || !item.text.trim()) continue;
      const role = item.role === "user" || item.type === "userMessage" ? "User" : "Assistant";
      const clean = redactSensitiveText(item.text, 2_000).trim();
      if (!clean) continue;
      turnLines.push(`[${role}] ${clean}`);
    }
    const block = turnLines.join("\n");
    if (!block) continue;
    if (total + block.length > MAX_CONTEXT_SNAPSHOT_CHARS && lines.length > 0) break;
    lines.unshift(block);
    total += block.length + 1;
  }
  if (lines.length === 0) {
    return `Parent (${provider}): ${safeTitle}\n(No recent text turns available in snapshot.)`;
  }
  return `Parent (${provider}): ${safeTitle}\n\n${lines.join("\n\n")}`;
}

export async function readParentRedactedSnapshot(
  userId: string,
  target: {
    hostId: string;
    sessionId: string;
    provider: UnifiedSessionProvider;
  },
  runtime: ContextRunnerRuntime = {},
): Promise<{ title: string; snapshot: string; turnCount: number }> {
  const database = runtime.database ?? coreDb;
  if (target.provider === "direct-model") {
    const nativeId = target.sessionId
      .replace(/^direct-model:/, "")
      .replace(/^dm:/, "");
    let raw;
    try {
      raw = readDirectModelChat(database, userId, nativeId, DEFAULT_CONTEXT_TURNS);
    } catch (error) {
      if (error instanceof TranscriptReaderError) {
        throw new SideChatError(
          error.message,
          error.status,
          error.code === "not_found" ? "not_found" : "validation_failed",
        );
      }
      throw error;
    }
    const normalized = normalizeTurns(raw.turns, raw.summary.updatedAt ?? raw.summary.createdAt, {
      includeToolOutput: false,
      maxTextChars: 2_000,
      maxOutputChars: 0,
    });
    const redacted = redactTranscriptTurns(normalized, { maxTextChars: 2_000, maxOutputChars: 0 });
    return {
      title: redactSensitiveText(raw.summary.title, 160),
      snapshot: formatTranscriptSnapshot(raw.summary.title, "direct-model", redacted),
      turnCount: redacted.length,
    };
  }
  const reader = runtime.transcriptReader ?? createDefaultTranscriptReader({ database });
  try {
    const read = await reader.readSession(userId, {
      hostId: target.hostId,
      sessionId: target.sessionId,
      provider: target.provider,
      turns: DEFAULT_CONTEXT_TURNS,
      redact: true,
    });
    const redacted = redactTranscriptTurns(read.turns, { maxTextChars: 2_000, maxOutputChars: 0 });
    return {
      title: redactSensitiveText(read.title, 160),
      snapshot: formatTranscriptSnapshot(read.title, target.provider, redacted),
      turnCount: redacted.length,
    };
  } catch {
    return {
      title: "parent conversation",
      snapshot: `Parent (${target.provider}): snapshot unavailable; answer strictly from the user's question without claiming knowledge of unseen parent messages.`,
      turnCount: 0,
    };
  }
}

export function resolveContextBackend(
  userId: string,
  requestedDirectModel: SideChatDirectModelSelection | null | undefined,
  runtime: ContextRunnerRuntime = {},
): {
  executionMode: Exclude<SideChatExecutionMode, "native">;
  directModel: SideChatDirectModelSelection | null;
  cliHost: HostRow | null;
} {
  const database = runtime.database ?? coreDb;
  ensureModelGatewaySchema(database);
  const endpoints = listSafeDirectModelEndpoints(userId, database);

  if (requestedDirectModel) {
    const match = endpoints.find((entry) => entry.id === requestedDirectModel.endpointId);
    if (!match) {
      throw new SideChatError("Direct Model endpoint was not found", 404, "not_found");
    }
    if (!match.enabled) {
      throw new SideChatError("Direct Model endpoint is disabled", 409, "conflict");
    }
    if (!match.available) {
      throw new SideChatError(
        "Direct Model endpoint is missing credentials",
        409,
        "conflict",
      );
    }
    return {
      executionMode: "context_direct_model",
      directModel: {
        endpointId: match.id,
        modelId: requestedDirectModel.modelId.trim(),
      },
      cliHost: null,
    };
  }

  if (runtime.streamChatFn) {
    return {
      executionMode: "context_direct_model",
      directModel: endpoints[0]?.models[0]
        ? { endpointId: endpoints[0].id, modelId: endpoints[0].models[0].modelId }
        : { endpointId: "injected", modelId: "injected" },
      cliHost: null,
    };
  }

  const firstAvailable = endpoints.find(
    (entry) => entry.available && entry.models.length > 0,
  );
  if (firstAvailable) {
    const preferredModel =
      firstAvailable.models.find((m) => m.streaming !== "unsupported") ??
      firstAvailable.models[0]!;
    return {
      executionMode: "context_direct_model",
      directModel: {
        endpointId: firstAvailable.id,
        modelId: preferredModel.modelId,
      },
      cliHost: null,
    };
  }

  const localClaudeHost = listHosts(userId).find(
    (entry) =>
      entry.config.kind === "local" &&
      entry.config.enabled !== false &&
      (!entry.config.providers || entry.config.providers.includes("claude-code")),
  );
  if (localClaudeHost) {
    return {
      executionMode: "context_cli",
      directModel: null,
      cliHost: localClaudeHost,
    };
  }

  throw new SideChatError(
    "No Direct Model endpoint or local read-only CLI is available for context side chat",
    409,
    "platform_unsupported",
  );
}

function defaultStreamChat(
  runtime: ContextRunnerRuntime,
): (request: CanonicalChatRequest) => AsyncIterable<CanonicalModelEvent> {
  if (runtime.streamChatFn) return runtime.streamChatFn;
  const database = runtime.database ?? coreDb;
  const nowFn = runtime.nowFn ?? (() => Date.now());
  ensureModelGatewaySchema(database);
  const endpointRepository = new SqliteModelEndpointRepository(database);
  const resolver = new VaultEndpointResolver({
    repository: endpointRepository,
    getMasterSecret: runtime.getMasterSecret,
    lookup: runtime.lookup,
  });
  const router = new ModelProtocolAdapterRouter(
    endpointRepository,
    new OpenAICompatibleAdapter({ resolver, now: nowFn }),
    new NativeProtocolModelAdapter({ resolver, now: nowFn }),
  );
  return (request) => router.streamChat(request);
}

function buildSystemPrompt(session: BtwContextSession): string {
  const isRwFix = session.permission === "workspace-write";
  return [
    isRwFix ? SIDE_CHAT_RW_FIX_POLICY : SIDE_CHAT_POLICY,
    isRwFix
      ? "You are diagnosing an error in a fallback context side chat without live workspace write tools. Provide exact root cause, file paths, and minimal concrete patch steps."
      : "You are answering an in-place /btw read-only side question using a redacted snapshot of the parent conversation.\nDo not modify files, execute tools, or claim to continue the parent turn. Answer concisely.",
    "",
    "--- Redacted Parent Snapshot (Reference Only) ---",
    session.contextSnapshot,
  ].join("\n");
}

function runDirectModelTurn(
  session: BtwContextSession,
  assistantMsg: SideChatStreamMessage,
  runtime: ContextRunnerRuntime,
): void {
  const controller = new AbortController();
  session.activeAbort = controller;
  session.status = "running";
  const streamChat = defaultStreamChat(runtime);
  const messages: CanonicalChatRequest["messages"] = [
    { role: "system", content: buildSystemPrompt(session) },
    ...session.messages
      .filter((entry) => entry.id !== assistantMsg.id && entry.text.trim())
      .slice(-20)
      .map((entry) => ({
        role: entry.role,
        content: entry.text,
      })),
  ];

  void (async () => {
    try {
      for await (const event of streamChat({
        userId: session.userId,
        endpointId: session.directModel!.endpointId,
        modelId: session.directModel!.modelId,
        messages,
        maxOutputTokens: 2048,
        temperature: 0.2,
        includeUsage: true,
        signal: controller.signal,
      })) {
        if (controller.signal.aborted || session.status === "closed") break;
        if (event.type === "text_delta" && event.text) {
          assistantMsg.text += event.text;
          emit(session, "assistant_delta", {
            messageId: assistantMsg.id,
            delta: event.text,
          });
        } else if (event.type === "error") {
          throw new Error(`Direct Model error (${event.code})`);
        }
      }
      if (session.status === "closed") return;
      assistantMsg.status = controller.signal.aborted ? "interrupted" : "done";
      session.status = "idle";
      emit(session, "assistant_done", {
        messageId: assistantMsg.id,
        text: assistantMsg.text,
        status: assistantMsg.status,
      });
      emit(session, "done", { status: assistantMsg.status });
    } catch (error) {
      if (session.status === "closed") return;
      if (controller.signal.aborted) {
        assistantMsg.status = "interrupted";
        session.status = "idle";
        emit(session, "assistant_done", {
          messageId: assistantMsg.id,
          text: assistantMsg.text,
          status: "interrupted",
        });
        emit(session, "done", { status: "interrupted" });
        return;
      }
      const message = redactSensitiveText(
        error instanceof Error ? error.message : String(error),
        300,
      );
      assistantMsg.status = "error";
      session.status = "error";
      emit(session, "assistant_done", {
        messageId: assistantMsg.id,
        text: assistantMsg.text,
        status: "error",
      });
      emit(session, "error", { message, code: "upstream_failed" });
    } finally {
      if (session.activeAbort === controller) session.activeAbort = null;
    }
  })();
}

function runStatelessClaudeTurn(
  session: BtwContextSession,
  assistantMsg: SideChatStreamMessage,
  runtime: ContextRunnerRuntime,
): void {
  const host = session.cliHost;
  if (!host) {
    assistantMsg.status = "error";
    session.status = "error";
    emit(session, "error", {
      message: "No local Claude CLI host is configured for context fallback",
      code: "platform_unsupported",
    });
    return;
  }
  const spec = buildLocalClaudeResumeCommand({
    hostConfig: host.config,
    sessionId: null,
    newSession: false,
    forkSession: false,
    persistSession: false,
    cwd: null,
    model: session.cliModel,
    permissionMode: "plan",
    binaryOverride: runtime.claudeBinaryOverride,
  });
  const usingDefaultSpawn = !runtime.claudeSpawnFn;
  const spawnSpec = usingDefaultSpawn
    ? prepareWindowsSpawn(spec.command, spec.args)
    : { command: spec.command, args: spec.args, shell: spec.shell, windowsHide: true };
  const launcher: LocalClaudeSpawnFn =
    runtime.claudeSpawnFn ??
    ((command, args, opts) =>
      spawn(command, [...args], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: opts.stdio,
        windowsHide: opts.windowsHide,
        shell: opts.shell,
        detached: opts.detached,
      }));
  const child = launcher(spawnSpec.command, spawnSpec.args, {
    env: spec.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: spawnSpec.shell,
    detached: process.platform !== "win32",
  });
  let aborted = false;
  let stdoutCarry = "";
  let stderrBuf = "";
  session.status = "running";
  session.activeChildKill = () => {
    aborted = true;
    try {
      if (usingDefaultSpawn) terminateProcessTree(child);
      else child.kill();
    } catch {
      /* already exited */
    }
  };
  const prompt = [
    buildSystemPrompt(session),
    "",
    "--- Side-Chat Conversation ---",
    ...session.messages
      .filter((m) => m.id !== assistantMsg.id && m.text.trim())
      .slice(-20)
      .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text}`),
  ].join("\n");

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutCarry += chunk;
    let nl = stdoutCarry.indexOf("\n");
    while (nl >= 0) {
      const parsed = parseClaudeStreamJsonLine(stdoutCarry.slice(0, nl));
      stdoutCarry = stdoutCarry.slice(nl + 1);
      if (parsed?.kind === "delta" && parsed.text) {
        assistantMsg.text += parsed.text;
        emit(session, "assistant_delta", {
          messageId: assistantMsg.id,
          delta: parsed.text,
        });
      } else if (parsed?.kind === "assistant" && parsed.text && !assistantMsg.text) {
        assistantMsg.text = parsed.text;
        emit(session, "assistant_delta", {
          messageId: assistantMsg.id,
          delta: parsed.text,
        });
      }
      nl = stdoutCarry.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderrBuf = (stderrBuf + chunk).slice(-2_000);
  });
  child.once("error", (err) => {
    if (session.status === "closed") return;
    session.activeChildKill = null;
    assistantMsg.status = "error";
    session.status = "error";
    emit(session, "error", {
      message: redactSensitiveText(err.message, 300),
      code: "upstream_failed",
    });
  });
  child.once("close", (code) => {
    if (session.status === "closed") return;
    session.activeChildKill = null;
    if (aborted) {
      assistantMsg.status = "interrupted";
      session.status = "idle";
      emit(session, "assistant_done", {
        messageId: assistantMsg.id,
        text: assistantMsg.text,
        status: "interrupted",
      });
      emit(session, "done", { status: "interrupted" });
      return;
    }
    if (code !== 0 && !assistantMsg.text) {
      assistantMsg.status = "error";
      session.status = "error";
      emit(session, "error", {
        message: redactSensitiveText(stderrBuf.trim() || `CLI exited (${code ?? "unknown"})`, 300),
        code: "upstream_failed",
      });
      return;
    }
    assistantMsg.status = "done";
    session.status = "idle";
    emit(session, "assistant_done", {
      messageId: assistantMsg.id,
      text: assistantMsg.text,
      status: "done",
    });
    emit(session, "done", { status: "done" });
  });
  try {
    child.stdin.write(`${prompt}\n`);
    child.stdin.end();
  } catch {
    /* handled via error/close */
  }
}

export function createContextSession(
  input: {
    relationId: string;
    userId: string;
    parentConversationId: string;
    hostId: string;
    parentProvider: string;
    parentTitle: string;
    executionMode: Exclude<SideChatExecutionMode, "native">;
    fallbackReason: string | null;
    directModel: SideChatDirectModelSelection | null;
    contextSnapshot: string;
    contextTurnCount: number;
    cliHost: HostRow | null;
    cliModel?: string | null;
    permission?: SideChatPermission;
    priorMessages?: SideChatStreamMessage[];
    initialMessage?: string | null;
  },
  runtime: ContextRunnerRuntime = {},
): BtwContextSession {
  const now = runtime.now ?? runtime.nowFn?.() ?? Date.now();
  pruneSessions(now);
  const session: BtwContextSession = {
    relationId: input.relationId,
    userId: input.userId,
    parentConversationId: input.parentConversationId,
    hostId: input.hostId,
    parentProvider: input.parentProvider,
    parentTitle: input.parentTitle,
    executionMode: input.executionMode,
    fallbackReason: input.fallbackReason,
    directModel: input.directModel,
    contextSnapshot: input.contextSnapshot,
    contextTurnCount: input.contextTurnCount,
    cliHost: input.cliHost,
    cliModel: input.cliModel ?? null,
    permission: input.permission === "workspace-write" ? "workspace-write" : "readonly",
    messages: input.priorMessages ? [...input.priorMessages] : [],
    status: "idle",
    activeAbort: null,
    activeChildKill: null,
    listeners: new Set(),
    createdAt: now,
    updatedAt: now,
  };
  contextSessions.set(keyOf(input.userId, input.relationId), session);
  if (input.initialMessage?.trim()) {
    sendContextMessage(input.userId, input.relationId, input.initialMessage.trim(), runtime);
  }
  return session;
}

export function getContextSession(
  userId: string,
  relationId: string,
): BtwContextSession | null {
  const key = keyOf(userId, relationId);
  const found = contextSessions.get(key) ?? null;
  if (found) {
    contextSessions.delete(key);
    contextSessions.set(key, found);
  }
  return found;
}

export function sendContextMessage(
  userId: string,
  relationId: string,
  text: string,
  runtime: ContextRunnerRuntime = {},
): { messageId: string } {
  const session = getContextSession(userId, relationId);
  if (!session) {
    throw new SideChatError("Context side-chat session is expired or not found", 404, "not_found");
  }
  if (session.status === "running") {
    throw new SideChatError("Wait for the current side-chat response or interrupt it", 409, "conflict");
  }
  const userMsg: SideChatStreamMessage = {
    id: randomUUID(),
    role: "user",
    text,
    createdAt: runtime.now ?? runtime.nowFn?.() ?? Date.now(),
    status: "done",
  };
  const assistantMsg: SideChatStreamMessage = {
    id: randomUUID(),
    role: "assistant",
    text: "",
    createdAt: runtime.now ?? runtime.nowFn?.() ?? Date.now(),
    status: "streaming",
  };
  pushMessage(session, userMsg);
  pushMessage(session, assistantMsg);
  session.status = "running";
  emit(session, "user_message", { message: userMsg });
  emit(session, "status", { status: "running" });

  if (session.executionMode === "context_direct_model" && session.directModel) {
    runDirectModelTurn(session, assistantMsg, runtime);
  } else {
    runStatelessClaudeTurn(session, assistantMsg, runtime);
  }
  return { messageId: userMsg.id };
}

export function subscribeContextStream(
  userId: string,
  relationId: string,
  listener: SideChatStreamListener,
): () => void {
  const session = getContextSession(userId, relationId);
  if (!session) {
    throw new SideChatError("Context side-chat session was not found", 404, "not_found");
  }
  session.listeners.add(listener);
  listener("meta", {
    relationId: session.relationId,
    forkKind: "context",
    executionMode: session.executionMode,
    fallbackReason: session.fallbackReason,
    directModel: session.directModel,
    contextTurnCount: session.contextTurnCount,
    status: session.status,
    messages: [...session.messages],
  });
  return () => {
    session.listeners.delete(listener);
  };
}

export function interruptContextSession(userId: string, relationId: string): boolean {
  const session = getContextSession(userId, relationId);
  if (!session) return false;
  let interrupted = false;
  if (session.activeAbort) {
    session.activeAbort.abort();
    interrupted = true;
  }
  if (session.activeChildKill) {
    session.activeChildKill();
    interrupted = true;
  }
  return interrupted;
}

export function closeContextSession(userId: string, relationId: string): void {
  const key = keyOf(userId, relationId);
  const session = contextSessions.get(key);
  if (!session) return;
  session.status = "closed";
  session.activeAbort?.abort();
  session.activeChildKill?.();
  emit(session, "done", { status: "closed" });
  session.listeners.clear();
  contextSessions.delete(key);
}

export function activeContextSessionCount(): number {
  return contextSessions.size;
}
