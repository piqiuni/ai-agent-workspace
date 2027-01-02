import type { ProviderId } from "../contracts.js";
import type {
  SessionSummary,
  SessionUsage,
  TranscriptItem,
  TranscriptTurn,
} from "../sessions.js";
import {
  SESSION_PROJECTION_MAX_ITEMS_PER_TURN,
  SESSION_PROJECTION_MAX_TEXT_BYTES,
  isCanceledTurnStatus,
  isCompletedTurnStatus,
  isFailedTurnStatus,
  isFinalAssistantItem,
  isRunningTurnStatus,
  type SessionProjectionEventRecord,
} from "./contracts.js";

export interface SessionProjectorIdentity {
  userId: string;
  hostId: string;
  providerId: ProviderId;
  providerInstanceId: string;
  sessionId: string;
  agentGeneration: string;
  connectionEpoch: string;
  connectionEpochOrdinal?: number;
}

export interface InternalTurn {
  turn: TranscriptTurn;
  finalVisible: boolean;
  settled: boolean;
  pendingCompleted: boolean;
  completedItems: Set<string>;
  startedItems: Set<string>;
}

export function cloneSummary(session: SessionSummary): SessionSummary {
  return { ...session };
}

export function cloneTurn(turn: TranscriptTurn): TranscriptTurn {
  return {
    ...turn,
    items: turn.items.map((item) => ({ ...item })),
  };
}

export function boundedText(value: string | null): string | null {
  if (value === null) return null;
  if (Buffer.byteLength(value, "utf8") <= SESSION_PROJECTION_MAX_TEXT_BYTES) return value;
  const suffix = "\n...[truncated]";
  const budget = SESSION_PROJECTION_MAX_TEXT_BYTES - Buffer.byteLength(suffix, "utf8");
  const prefix = Buffer.from(value, "utf8")
    .subarray(0, Math.max(0, budget))
    .toString("utf8")
    .replace(/\uFFFD+$/u, "");
  return `${prefix}${suffix}`;
}

function boundedItem(item: TranscriptItem): TranscriptItem {
  return item.text
    ? { ...item, text: boundedText(item.text) ?? item.text }
    : { ...item };
}

export function compactItems(items: TranscriptItem[]): TranscriptItem[] {
  if (items.length <= SESSION_PROJECTION_MAX_ITEMS_PER_TURN) {
    return items.map(boundedItem);
  }
  let lastFinalIndex = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isFinalAssistantItem(items[index]!)) {
      lastFinalIndex = index;
      break;
    }
  }
  const tailStart = items.length - SESSION_PROJECTION_MAX_ITEMS_PER_TURN;
  const kept = items.slice(Math.max(0, tailStart));
  if (lastFinalIndex >= 0 && lastFinalIndex < tailStart) {
    kept[kept.length - 1] = items[lastFinalIndex]!;
  }
  return kept.map(boundedItem);
}

export function notifySessionProjectorRecord(
  listener: ((record: SessionProjectionEventRecord) => void) | undefined,
  record: SessionProjectionEventRecord,
): void {
  if (!listener) return;
  try {
    listener({
      ...record,
      envelope: {
        ...record.envelope,
        usageInputs: record.envelope.usageInputs
          ? { ...record.envelope.usageInputs }
          : null,
      },
    });
  } catch {
    /* projection observers must never alter durable in-memory ordering */
  }
}

export function normalizeTurn(raw: TranscriptTurn): InternalTurn {
  const turn = cloneTurn(raw);
  turn.items = compactItems(turn.items);
  const itemIds = turn.items.filter((item) => item.id).map((item) => item.id);
  const completedItems = new Set(itemIds);
  const lastItem = turn.items.at(-1);
  const finalVisible = Boolean(
    lastItem && completedItems.has(lastItem.id) && isFinalAssistantItem(lastItem),
  );
  const completed = isCompletedTurnStatus(turn.status);
  const failed = isFailedTurnStatus(turn.status);
  const canceled = isCanceledTurnStatus(turn.status);
  const pendingCompleted = completed && !finalVisible;
  const settled = (completed && finalVisible) || failed || canceled;
  return {
    turn: {
      ...turn,
      status: pendingCompleted ? "running" : turn.status,
    },
    finalVisible,
    settled,
    pendingCompleted,
    completedItems,
    startedItems: new Set(completedItems),
  };
}

export function hasFinalAssistant(turn: InternalTurn): boolean {
  const last = turn.turn.items.at(-1);
  return turn.finalVisible
    || Boolean(last && turn.completedItems.has(last.id) && isFinalAssistantItem(last));
}

function restoreMergedTurnState(turn: InternalTurn, rawStatus: string): void {
  if (isCompletedTurnStatus(rawStatus)) {
    turn.settled = turn.finalVisible;
    turn.pendingCompleted = !turn.finalVisible;
    turn.turn.status = turn.finalVisible ? "completed" : "running";
  } else if (isFailedTurnStatus(rawStatus)) {
    turn.settled = true;
    turn.pendingCompleted = false;
    turn.turn.status = "failed";
  } else if (isCanceledTurnStatus(rawStatus)) {
    turn.settled = true;
    turn.pendingCompleted = false;
    turn.turn.status = "canceled";
  }
}

export function mergeTurn(
  previous: InternalTurn,
  raw: TranscriptTurn,
  normalized: InternalTurn,
): InternalTurn {
  const byId = new Map(normalized.turn.items.map((item) => [item.id, item]));
  for (const item of previous.turn.items) {
    if (!byId.has(item.id) || previous.completedItems.has(item.id)) {
      byId.set(item.id, { ...item });
    }
  }
  normalized.turn.items = compactItems([...byId.values()]);
  normalized.completedItems = new Set([
    ...previous.completedItems,
    ...normalized.completedItems,
  ]);
  normalized.startedItems = new Set([
    ...previous.startedItems,
    ...normalized.startedItems,
  ]);
  const last = normalized.turn.items.at(-1);
  normalized.finalVisible = previous.finalVisible || Boolean(
    last && normalized.completedItems.has(last.id) && isFinalAssistantItem(last),
  );
  if (previous.settled) {
    normalized.settled = true;
    normalized.pendingCompleted = false;
    normalized.turn.status = previous.turn.status;
    normalized.turn.completedAt = previous.turn.completedAt;
    normalized.turn.error = previous.turn.error;
    return normalized;
  }
  restoreMergedTurnState(normalized, raw.status);
  if (previous.pendingCompleted && !normalized.settled) {
    normalized.pendingCompleted = true;
    normalized.turn.status = "running";
  }
  return normalized;
}

export function finalAssistantText(turn: InternalTurn | null): string | null {
  if (!turn) return null;
  for (let index = turn.turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.turn.items[index]!;
    if (isFinalAssistantItem(item)) return item.text?.trim() ?? null;
  }
  return null;
}

export function finalAssistantItem(turn: InternalTurn): TranscriptItem | null {
  for (let index = turn.turn.items.length - 1; index >= 0; index -= 1) {
    const item = turn.turn.items[index]!;
    if (isFinalAssistantItem(item)) return item;
  }
  return null;
}

export function mergeUsage(
  current: SessionUsage | null,
  incoming: SessionUsage | null | undefined,
): SessionUsage | null {
  if (!incoming) return current;
  if (!current) return { ...incoming };
  const currentAt =
    typeof current.sampledAt === "number" && Number.isFinite(current.sampledAt)
      ? current.sampledAt
      : -1;
  const incomingAt =
    typeof incoming.sampledAt === "number" && Number.isFinite(incoming.sampledAt)
      ? incoming.sampledAt
      : -1;
  if (incomingAt < currentAt) return current;
  if (incomingAt === currentAt) {
    const currentTotal =
      typeof current.totalTokens === "number" && Number.isFinite(current.totalTokens)
        ? current.totalTokens
        : -1;
    const incomingTotal =
      typeof incoming.totalTokens === "number" && Number.isFinite(incoming.totalTokens)
        ? incoming.totalTokens
        : -1;
    return incomingTotal > currentTotal ? { ...incoming } : current;
  }
  return { ...incoming };
}

export function toolish(itemType: string): boolean {
  return /command|tool|mcp|web|search|patch|function/i.test(itemType);
}
