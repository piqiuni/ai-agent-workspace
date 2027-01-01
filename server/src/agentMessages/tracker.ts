import type { ObservedCodexEvent } from "../codexProtocolObserver.js";
import {
  getAgentMessage,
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
  type AgentMessageFinalActivity,
  type AgentTurnSettlementState,
} from "./contracts.js";
import { publishAgentMessageEvent } from "./eventBus.js";
import { presentAgentMessageEvent } from "./presentation.js";

export interface AgentMessageTrackingRuntime {
  connection?: HostConnection;
  readFinalActivity?: (
    connection: HostConnection,
    message: AgentMessageRow,
    turnId: string,
  ) => Promise<AgentMessageFinalActivity>;
}

interface TrackerEntry {
  connection: HostConnection;
  unsubscribe: () => void;
  chain: Promise<void>;
  finished: boolean;
}

const trackers = new Map<string, TrackerEntry>();
const MAX_ACTIVE_TRACKERS = 256;

function trackerKey(userId: string, messageId: string): string {
  return `${userId}\u0000${messageId}`;
}

function boundedText(text: string | null): {
  text: string | null;
  truncated: boolean;
} {
  if (!text) return { text: null, truncated: false };
  const safe = redactSensitiveText(text, AGENT_MESSAGE_MAX_FINAL_ACTIVITY_BYTES);
  const truncated = safe.endsWith("…[truncated]");
  return { text: safe, truncated };
}

function assistantText(turn: TranscriptTurn): string | null {
  for (let index = turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.items[index]!;
    if (item.type === "agentMessage" && item.text?.trim()) return item.text.trim();
  }
  return turn.error?.trim() || null;
}

export async function readAgentMessageFinalActivity(
  connection: HostConnection,
  message: AgentMessageRow,
  turnId: string,
): Promise<AgentMessageFinalActivity> {
  const observedAtClientMs = Date.now();
  try {
    const result = await connection.request<{ data?: unknown[] }>(
      "thread/turns/list",
      {
        threadId: message.nativeId || message.sessionId,
        limit: 8,
        sortDirection: "desc",
        itemsView: "full",
      },
      30_000,
    );
    const turns = (Array.isArray(result.data) ? result.data : [])
      .map((raw) => mapTurn(raw, message.hostId, message.cwd));
    const turn = turns.find((entry) => entry.id === turnId) ?? null;
    const bounded = boundedText(turn ? assistantText(turn) : null);
    return {
      state: bounded.text ? "available" : "unavailable",
      turnId,
      text: bounded.text,
      truncated: bounded.truncated,
      observedAtClientMs,
    };
  } catch {
    return {
      state: "unavailable",
      turnId,
      text: null,
      truncated: false,
      observedAtClientMs,
    };
  }
}

function settlementState(status: ObservedCodexEvent["status"]): AgentTurnSettlementState {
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

function stopTracker(userId: string, messageId: string, entry: TrackerEntry): void {
  if (entry.finished) return;
  entry.finished = true;
  entry.unsubscribe();
  const keyValue = trackerKey(userId, messageId);
  if (trackers.get(keyValue) === entry) trackers.delete(keyValue);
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
    if (!current || current.settlementState !== null) {
      stopTracker(userId, messageId, entry);
      return;
    }
    if (event.threadId !== (current.nativeId || current.sessionId)) return;
    const connectionEpoch = connection.connectionEpoch ?? current.connectionEpoch;
    const at = Date.now();
    if (
      event.kind === "turn"
      && event.method === "turn/started"
      && event.status === "started"
    ) {
      if (current.turnId && event.turnId !== current.turnId) return;
      if (!current.turnId && current.baselineTurnId === event.turnId) return;
      const updated = recordAgentMessageReceipt({
        userId,
        messageId,
        state: "delivered",
        eventType: "delivery.delivered",
        at,
        connectionEpoch,
        turnId: event.turnId,
      });
      if (updated) publishAgentMessageEvent(userId, presentAgentMessageEvent(updated.event));
      return;
    }
    if (
      event.kind !== "turn"
      || event.method !== "turn/completed"
      || event.status === "started"
    ) {
      return;
    }
    if (current.turnId && event.turnId !== current.turnId) return;
    if (!current.turnId && current.baselineTurnId === event.turnId) return;
    const state = settlementState(event.status);
    const finalActivity = (runtime.readFinalActivity ?? readAgentMessageFinalActivity)(
      connection,
      { ...current, turnId: current.turnId ?? event.turnId },
      event.turnId,
    );
    const activity = await finalActivity;
    const settled = recordAgentMessageSettlement({
      userId,
      messageId,
      state,
      eventType: eventTypeForSettlement(state),
      at: Date.now(),
      connectionEpoch,
      turnId: event.turnId,
      finalActivity: activity,
    });
    if (settled) {
      publishAgentMessageEvent(
        userId,
        presentAgentMessageEvent(settled.settlementEvent),
      );
      if (settled.activityEvent) {
        publishAgentMessageEvent(
          userId,
          presentAgentMessageEvent(settled.activityEvent),
        );
      }
    }
    stopTracker(userId, messageId, entry);
  }).catch(() => {
    /* persisted state remains authoritative; a later subscription retries observation */
  });
}

export async function ensureAgentMessageTracking(
  userId: string,
  messageId: string,
  runtime: AgentMessageTrackingRuntime = {},
): Promise<void> {
  const message = getAgentMessage(userId, messageId);
  if (
    !message
    || message.providerId !== "codex"
    || message.settlementState !== null
    || message.receiptState === "outcome_unknown"
  ) {
    return;
  }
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
      oldEntry.unsubscribe();
      trackers.delete(oldKey);
    }
  }

  const entry: TrackerEntry = {
    connection,
    unsubscribe: () => {},
    chain: Promise.resolve(),
    finished: false,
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
}

export function clearAgentMessageTrackersForTests(): void {
  for (const entry of trackers.values()) {
    entry.finished = true;
    entry.unsubscribe();
  }
  trackers.clear();
}
