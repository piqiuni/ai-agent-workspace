import type {
  SessionStatus,
  SessionSummary,
  TranscriptItem,
  TranscriptTurn,
  ToolCallInfo,
} from "../../sessions.js";
import {
  MAX_ITEM_TEXT,
  MAX_TRANSCRIPT_ITEMS,
  MAX_TRANSCRIPT_TURNS,
  MAX_TOOL_OUTPUT,
  type AcpSessionSnapshot,
  type AcpUsage,
  bounded,
  jsonText,
  numberOrNull,
  text,
} from "./types.js";
import {
  listAcpSessionsForHost,
  type AcpSessionState,
  type AcpTurnState,
} from "./sessionStore.js";
import { recordSpeedEvent } from "../../usage/speedTracker.js";

export function sessionSummary(state: AcpSessionState): SessionSummary {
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

export function notify(state: AcpSessionState, event: string, data: unknown): void {
  for (const listener of state.listeners) listener(event, data);
}

export function pushTurnPatch(state: AcpSessionState, turn: AcpTurnState): void {
  notify(state, "patch", {
    session: sessionSummary(state),
    turns: [transcriptTurn(turn)],
  });
}

export function updateStatus(state: AcpSessionState, status: SessionStatus): void {
  if (state.status === status) return;
  state.status = status;
  state.updatedAt = Date.now();
  recordSpeedEvent({
    userId: state.userId,
    hostId: state.hostId,
    hostName: state.hostName,
    provider: "agy",
    sessionId: state.canonicalId,
    active: status === "running",
    ...(status === "running" ? { lifecycle: true, activeReason: "thinking" as const } : {}),
  });
  notify(state, "status", { threadId: state.canonicalId, status });
}

export function ensureTurn(state: AcpSessionState): AcpTurnState | null {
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

export function appendChunk(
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
  recordSpeedEvent({
    userId: state.userId,
    hostId: state.hostId,
    hostName: state.hostName,
    provider: "agy",
    sessionId: state.canonicalId,
    deltaOutputTokens: Math.max(1, Math.ceil(chunk.length / 4)),
    active: true,
    activeReason: "streaming",
  });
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

export function applyToolCall(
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

export function applyUsage(
  state: AcpSessionState,
  update: Record<string, unknown>,
): void {
  const costRecord =
    update.cost && typeof update.cost === "object"
      ? (update.cost as Record<string, unknown>)
      : null;
  const amount = costRecord ? numberOrNull(costRecord.amount) : null;
  const currency = costRecord ? text(costRecord.currency) : "";
  const inputTokens = numberOrNull(update.inputTokens ?? update.input_tokens);
  const cachedInputTokens = numberOrNull(
    update.cachedInputTokens ?? update.cached_input_tokens ?? update.cache_read_input_tokens,
  );
  const outputTokens = numberOrNull(update.outputTokens ?? update.output_tokens);
  const lastOutputTokens = numberOrNull(update.lastOutputTokens ?? update.last_output_tokens);
  const lastDurationMs = numberOrNull(update.lastDurationMs ?? update.last_duration_ms);
  const tokensPerSecond = numberOrNull(update.tokensPerSecond ?? update.tokens_per_second);
  const cacheHitRate =
    inputTokens !== null && inputTokens > 0 && cachedInputTokens !== null
      ? Math.min(100, Math.round((cachedInputTokens / inputTokens) * 1000) / 10)
      : numberOrNull(update.cacheHitRate);
  state.usage = {
    used: numberOrNull(update.used),
    size: numberOrNull(update.size),
    cost:
      amount !== null && currency
        ? { amount, currency }
        : null,
    steps: state.toolCallIds.size,
    updatedAt: Date.now(),
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(cachedInputTokens !== null ? { cachedInputTokens } : {}),
    ...(cacheHitRate !== null ? { cacheHitRate } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(lastOutputTokens !== null ? { lastOutputTokens } : {}),
    ...(lastDurationMs !== null ? { lastDurationMs } : {}),
    ...(tokensPerSecond !== null ? { tokensPerSecond } : {}),
  };
  state.updatedAt = Date.now();
  recordSpeedEvent({
    userId: state.userId,
    hostId: state.hostId,
    hostName: state.hostName,
    provider: "agy",
    sessionId: state.canonicalId,
    cumulativeOutputTokens: state.usage.outputTokens ?? null,
    cumulativeTotalTokens: state.usage.used,
    active: state.status === "running",
  });
  notify(state, "usage", state.usage);
}

export function acpSessionSummaryForHost(
  userId: string,
  hostId: string,
): Array<SessionSummary & {
  conversationId: string;
  usage: AcpUsage | null;
  numSteps: number;
}> {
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
