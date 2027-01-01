import type { ObservedCodexEvent } from "../codexProtocolObserver.js";
import {
  getAgentMessage,
  recordAgentMessageFinalActivity,
  recordAgentMessageReceipt,
  recordAgentMessageSettlement,
  type AgentMessageRow,
} from "../db/agentMessages.js";
import { getHost } from "../db.js";
import { connectionFor } from "../hub.js";
import type { HostConnection } from "../rpc/host-connection.js";
import {
  mapTurn,
  type TranscriptTurn,
} from "../sessions.js";
import { redactSensitiveText } from "../sessions/redaction.js";
import {
  AGENT_MESSAGE_MAX_FINAL_ACTIVITY_BYTES,
  isTerminalAgentMessage,
  type AgentMessageFinalActivity,
  type AgentTurnSettlementState,
} from "./contracts.js";
import { publishAgentMessageEvent } from "./eventBus.js";
import { presentAgentMessage, presentAgentMessageEvent } from "./presentation.js";

const TURN_PAGE_LIMIT = 100;
const MAX_TURN_PAGES = 50;
const DEFAULT_RETRY_BASE_MS = 500;

export interface AgentMessageTrackingRuntime {
  connection?: HostConnection;
  readFinalActivity?: (
    connection: HostConnection,
    message: AgentMessageRow,
    turnId: string,
  ) => Promise<AgentMessageFinalActivity>;
  finalActivityRetryBaseMs?: number;
  /** Finite only for deterministic tests; production retries while tracking capacity remains. */
  finalActivityMaxRetries?: number;
}

interface TrackerEntry {
  connection: HostConnection;
  unsubscribe: () => void;
  chain: Promise<void>;
  finished: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryAttempts: number;
}

type CorrelatedTurnSearch =
  | {
      state: "matched";
      raw: Record<string, unknown>;
      turn: TranscriptTurn;
      turnId: string;
      itemsFull: boolean;
    }
  | { state: "unrelated" | "exhausted" | "retryable" };

interface TurnHint {
  turnId: string;
  completed: boolean;
  status: ObservedCodexEvent["status"] | null;
}

const trackers = new Map<string, TrackerEntry>();
const MAX_ACTIVE_TRACKERS = 256;

function trackerKey(userId: string, messageId: string): string {
  return `${userId}\u0000${messageId}`;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function settlementStateOfStatus(
  status: string | null,
): AgentTurnSettlementState | null {
  const normalized = (status ?? "").toLowerCase().replaceAll("_", "");
  if (normalized === "completed" || normalized === "done") return "completed";
  if (normalized === "failed" || normalized === "error") return "failed";
  if (normalized === "interrupted" || normalized === "canceled" || normalized === "cancelled") {
    return "canceled";
  }
  return null;
}

function observedSettlementState(
  status: ObservedCodexEvent["status"],
): AgentTurnSettlementState {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "interrupted" || status === "canceled") return "canceled";
  return "outcome_unknown";
}

function eventTypeForSettlement(
  state: AgentTurnSettlementState,
): "settlement.completed" | "settlement.failed" | "settlement.canceled" | "settlement.outcome_unknown" {
  return `settlement.${state}`;
}

function turnMatchesClientId(raw: Record<string, unknown>, clientId: string): boolean {
  if (!clientId) return false;
  if (textOf(raw.clientUserMessageId) === clientId) return true;
  const items = Array.isArray(raw.items) ? raw.items : [];
  return items.some((value) => {
    const item = recordOf(value);
    if (!item || item.type !== "userMessage") return false;
    return textOf(item.clientId) === clientId
      || textOf(item.clientUserMessageId) === clientId;
  });
}

function rawTurnId(raw: Record<string, unknown>): string {
  return textOf(raw.id).trim();
}

function rawTurnStatus(raw: Record<string, unknown>): string | null {
  const status = raw.status;
  if (typeof status === "string") return status;
  const record = recordOf(status);
  if (record && typeof record.type === "string") return record.type;
  return null;
}

function rawTurnItemsFull(raw: Record<string, unknown>): boolean {
  return raw.itemsView === "full" && Array.isArray(raw.items);
}

function boundedText(text: string | null): {
  text: string | null;
  truncated: boolean;
} {
  if (!text) return { text: null, truncated: false };
  const safe = redactSensitiveText(text, AGENT_MESSAGE_MAX_FINAL_ACTIVITY_BYTES);
  return {
    text: safe,
    truncated: safe.endsWith("…[truncated]"),
  };
}

function assistantText(turn: TranscriptTurn): string | null {
  for (let index = turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.items[index]!;
    if (item.type === "agentMessage" && item.text?.trim()) return item.text.trim();
  }
  return turn.error?.trim() || null;
}

function activityFromTurn(
  raw: Record<string, unknown>,
  turn: TranscriptTurn,
  turnId: string,
  terminal: boolean,
): AgentMessageFinalActivity {
  const observedAtClientMs = Date.now();
  const bounded = boundedText(assistantText(turn));
  if (bounded.text) {
    return {
      state: "available",
      turnId,
      text: bounded.text,
      truncated: bounded.truncated,
      observedAtClientMs,
    };
  }
  if (
    terminal
    && rawTurnItemsFull(raw)
    && settlementStateOfStatus(rawTurnStatus(raw)) !== null
  ) {
    return {
      state: "unavailable",
      turnId,
      text: null,
      truncated: false,
      observedAtClientMs,
    };
  }
  return {
    state: "pending",
    turnId,
    text: null,
    truncated: false,
    observedAtClientMs,
  };
}

async function findCorrelatedTurn(
  connection: HostConnection,
  message: AgentMessageRow,
  expectedTurnId: string | null,
): Promise<CorrelatedTurnSearch> {
  const clientId = message.clientUserMessageId || message.messageId;
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let sawTargetWithoutCorrelation = false;

  for (let page = 0; page < MAX_TURN_PAGES; page += 1) {
    let result: { data?: unknown; nextCursor?: unknown };
    try {
      result = await connection.request<{ data?: unknown; nextCursor?: unknown }>(
        "thread/turns/list",
        {
          threadId: message.nativeId || message.sessionId,
          limit: TURN_PAGE_LIMIT,
          sortDirection: "desc",
          itemsView: "full",
          ...(cursor ? { cursor } : {}),
        },
        30_000,
      );
    } catch {
      return { state: "retryable" };
    }
    if (!Array.isArray(result.data)) return { state: "retryable" };
    for (const candidate of result.data) {
      const raw = recordOf(candidate);
      if (!raw) continue;
      const turnId = rawTurnId(raw);
      if (!turnId) continue;
      if (expectedTurnId && turnId !== expectedTurnId) continue;
      if (turnMatchesClientId(raw, clientId)) {
        return {
          state: "matched",
          raw,
          turn: mapTurn(raw, message.hostId, message.cwd),
          turnId,
          itemsFull: rawTurnItemsFull(raw),
        };
      }
      if (expectedTurnId && turnId === expectedTurnId) {
        sawTargetWithoutCorrelation = true;
        if (rawTurnItemsFull(raw)) return { state: "unrelated" };
      }
    }
    if (result.nextCursor === null) {
      return sawTargetWithoutCorrelation
        ? { state: "unrelated" }
        : { state: "exhausted" };
    }
    if (typeof result.nextCursor !== "string" || !result.nextCursor) {
      return { state: "retryable" };
    }
    if (seenCursors.has(result.nextCursor)) return { state: "retryable" };
    seenCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return { state: "retryable" };
}

export async function readAgentMessageFinalActivity(
  connection: HostConnection,
  message: AgentMessageRow,
  turnId: string,
): Promise<AgentMessageFinalActivity> {
  const search = await findCorrelatedTurn(connection, message, turnId);
  if (search.state !== "matched") {
    return {
      state: "pending",
      turnId,
      text: null,
      truncated: false,
      observedAtClientMs: Date.now(),
    };
  }
  return activityFromTurn(
    search.raw,
    search.turn,
    turnId,
    settlementStateOfStatus(rawTurnStatus(search.raw)) !== null,
  );
}

function stopTracker(userId: string, messageId: string, entry: TrackerEntry): void {
  if (entry.finished) return;
  entry.finished = true;
  if (entry.retryTimer) clearTimeout(entry.retryTimer);
  entry.retryTimer = null;
  entry.unsubscribe();
  const keyValue = trackerKey(userId, messageId);
  if (trackers.get(keyValue) === entry) trackers.delete(keyValue);
}

function scheduleRetry(
  userId: string,
  messageId: string,
  entry: TrackerEntry,
  runtime: AgentMessageTrackingRuntime,
): void {
  if (entry.finished || entry.retryTimer) return;
  const maxAttempts = runtime.finalActivityMaxRetries === undefined
    ? null
    : Math.max(1, Math.trunc(runtime.finalActivityMaxRetries));
  if (maxAttempts !== null && entry.retryAttempts >= maxAttempts) {
    stopTracker(userId, messageId, entry);
    return;
  }
  const base = Math.max(
    10,
    Math.trunc(runtime.finalActivityRetryBaseMs ?? DEFAULT_RETRY_BASE_MS),
  );
  const delay = Math.min(30_000, base * (2 ** entry.retryAttempts));
  entry.retryAttempts += 1;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    if (entry.finished) return;
    entry.chain = entry.chain
      .then(() => reconcileMessage(userId, messageId, entry.connection, entry, runtime, null))
      .catch(() => {
        scheduleRetry(userId, messageId, entry, runtime);
      });
  }, delay);
}

async function readActivity(
  connection: HostConnection,
  message: AgentMessageRow,
  search: Extract<CorrelatedTurnSearch, { state: "matched" }>,
  runtime: AgentMessageTrackingRuntime,
  terminal: boolean,
): Promise<AgentMessageFinalActivity> {
  if (runtime.readFinalActivity) {
    try {
      return await runtime.readFinalActivity(connection, message, search.turnId);
    } catch {
      return {
        state: "pending",
        turnId: search.turnId,
        text: null,
        truncated: false,
        observedAtClientMs: Date.now(),
      };
    }
  }
  return activityFromTurn(search.raw, search.turn, search.turnId, terminal);
}

async function reconcileMessage(
  userId: string,
  messageId: string,
  connection: HostConnection,
  entry: TrackerEntry,
  runtime: AgentMessageTrackingRuntime,
  hint: TurnHint | null,
): Promise<void> {
  if (entry.finished) return;
  let current = getAgentMessage(userId, messageId);
  if (!current || isTerminalAgentMessage(presentAgentMessage(current))) {
    stopTracker(userId, messageId, entry);
    return;
  }

  if (current.settlementState !== null && current.finalActivity?.state === "pending") {
    const search = await findCorrelatedTurn(
      connection,
      current,
      current.turnId ?? current.finalActivity.turnId,
    );
    if (search.state !== "matched") {
      scheduleRetry(userId, messageId, entry, runtime);
      return;
    }
    const terminal = settlementStateOfStatus(rawTurnStatus(search.raw)) !== null
      || current.settlementState !== null;
    const activity = await readActivity(connection, current, search, runtime, terminal);
    if (activity.state === "pending") {
      scheduleRetry(userId, messageId, entry, runtime);
      return;
    }
    const updated = recordAgentMessageFinalActivity({
      userId,
      messageId,
      at: Date.now(),
      connectionEpoch: connection.connectionEpoch ?? current.connectionEpoch,
      finalActivity: activity,
    });
    if (updated) {
      publishAgentMessageEvent(userId, presentAgentMessageEvent(updated.event));
    }
    stopTracker(userId, messageId, entry);
    return;
  }

  const expectedTurnId = current.turnId ?? (hint?.completed ? hint.turnId : null);
  let search = await findCorrelatedTurn(connection, current, expectedTurnId);
  if (
    search.state !== "matched"
    && !current.turnId
    && hint?.completed
  ) {
    // Recover a completed input whose specific completion event was unavailable.
    search = await findCorrelatedTurn(connection, current, null);
  }
  if (search.state !== "matched") {
    if (hint?.completed) scheduleRetry(userId, messageId, entry, runtime);
    return;
  }

  const connectionEpoch = connection.connectionEpoch ?? current.connectionEpoch;
  const turnSettlement = settlementStateOfStatus(rawTurnStatus(search.raw));
  const eventSettlement = hint?.completed
    && hint.turnId === search.turnId
    && hint.status
    ? observedSettlementState(hint.status)
    : null;
  const settlement = turnSettlement ?? eventSettlement;

  if (current.turnId !== search.turnId || current.receiptState === "queued" || current.receiptState === "dispatched") {
    const delivered = recordAgentMessageReceipt({
      userId,
      messageId,
      state: "delivered",
      eventType: "delivery.delivered",
      at: Date.now(),
      connectionEpoch,
      turnId: search.turnId,
    });
    if (delivered) publishAgentMessageEvent(userId, presentAgentMessageEvent(delivered.event));
    current = delivered?.row ?? getAgentMessage(userId, messageId) ?? current;
  }

  if (!settlement) {
    if (hint?.completed) scheduleRetry(userId, messageId, entry, runtime);
    return;
  }

  const activity = await readActivity(
    connection,
    current,
    search,
    runtime,
    true,
  );
  const settled = recordAgentMessageSettlement({
    userId,
    messageId,
    state: settlement,
    eventType: eventTypeForSettlement(settlement),
    at: Date.now(),
    connectionEpoch,
    turnId: search.turnId,
    finalActivity: activity,
  });
  if (settled) {
    publishAgentMessageEvent(userId, presentAgentMessageEvent(settled.settlementEvent));
    if (settled.activityEvent) {
      publishAgentMessageEvent(userId, presentAgentMessageEvent(settled.activityEvent));
    }
  }
  if (activity.state === "pending") {
    scheduleRetry(userId, messageId, entry, runtime);
  } else {
    stopTracker(userId, messageId, entry);
  }
}

function processObserved(
  userId: string,
  messageId: string,
  connection: HostConnection,
  entry: TrackerEntry,
  event: ObservedCodexEvent,
  runtime: AgentMessageTrackingRuntime,
): void {
  entry.chain = entry.chain.then(async () => {
    if (entry.finished) return;
    const current = getAgentMessage(userId, messageId);
    if (!current || isTerminalAgentMessage(presentAgentMessage(current))) {
      stopTracker(userId, messageId, entry);
      return;
    }
    if (event.threadId !== (current.nativeId || current.sessionId)) return;
    if (event.kind !== "turn") return;
    if (event.method !== "turn/started" && event.method !== "turn/completed") return;
    const completed = event.method === "turn/completed";
    const hint: TurnHint = {
      turnId: event.turnId,
      completed,
      status: completed ? event.status : null,
    };
    if (
      !completed
      && current.turnId
      && current.turnId !== event.turnId
    ) return;
    await reconcileMessage(userId, messageId, connection, entry, runtime, hint);
  }).catch(() => {
    scheduleRetry(userId, messageId, entry, runtime);
  });
}

export async function ensureAgentMessageTracking(
  userId: string,
  messageId: string,
  runtime: AgentMessageTrackingRuntime = {},
): Promise<void> {
  const message = getAgentMessage(userId, messageId);
  if (!message || isTerminalAgentMessage(presentAgentMessage(message))) return;
  if (message.providerId !== "codex") return;
  const host = getHost(userId, message.hostId);
  if (!host) return;
  let connection = runtime.connection;
  if (!connection) {
    connection = connectionFor(userId, host);
    await connection.ensureConnected();
  }
  const keyValue = trackerKey(userId, messageId);
  const existing = trackers.get(keyValue);
  if (existing && existing.connection === connection && !existing.finished) return;
  if (existing) stopTracker(userId, messageId, existing);
  if (trackers.size >= MAX_ACTIVE_TRACKERS) {
    const oldest = trackers.entries().next().value as [string, TrackerEntry] | undefined;
    if (oldest) {
      const [oldKey, oldEntry] = oldest;
      oldEntry.finished = true;
      if (oldEntry.retryTimer) clearTimeout(oldEntry.retryTimer);
      oldEntry.retryTimer = null;
      oldEntry.unsubscribe();
      trackers.delete(oldKey);
    }
  }

  const entry: TrackerEntry = {
    connection,
    unsubscribe: () => {},
    chain: Promise.resolve(),
    finished: false,
    retryTimer: null,
    retryAttempts: 0,
  };
  const subscription = connection.subscribeObservedWithReplay(
    null,
    (event) => processObserved(userId, messageId, connection!, entry, event, runtime),
  );
  entry.unsubscribe = subscription.unsubscribe;
  trackers.set(keyValue, entry);
  for (const replay of subscription.replay.events) {
    processObserved(userId, messageId, connection, entry, replay.event, runtime);
  }
  if (message.settlementState !== null && message.finalActivity?.state === "pending") {
    entry.chain = entry.chain
      .then(() => reconcileMessage(userId, messageId, connection!, entry, runtime, null))
      .catch(() => scheduleRetry(userId, messageId, entry, runtime));
  }
}

export function clearAgentMessageTrackersForTests(): void {
  for (const entry of trackers.values()) {
    entry.finished = true;
    if (entry.retryTimer) clearTimeout(entry.retryTimer);
    entry.unsubscribe();
  }
  trackers.clear();
}
