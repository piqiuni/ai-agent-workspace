import type { Notification } from "./rpc/transport.js";
import { redactAbsolutePaths } from "./probe.js";

export const CODEX_PROTOCOL_DESCRIPTOR_VERSION = "codex-app-server.v1" as const;

const READ_METHODS = Object.freeze([
  "initialize",
  "thread/list",
  "thread/read",
  "thread/loaded/list",
] as const);

const OBSERVED_NOTIFICATIONS = Object.freeze([
  "turn/started",
  "turn/completed",
  "item/started",
  "item/completed",
] as const);

const WRITE_METHODS = Object.freeze([
  "thread/start",
  "thread/fork",
  "turn/start",
  "turn/interrupt",
] as const);

export interface CodexProtocolDescriptor {
  version: typeof CODEX_PROTOCOL_DESCRIPTOR_VERSION;
  readMethods: typeof READ_METHODS;
  observedNotifications: typeof OBSERVED_NOTIFICATIONS;
  writeMethods: typeof WRITE_METHODS;
  observationMode: "read_only";
}

export const CODEX_PROTOCOL_DESCRIPTOR: CodexProtocolDescriptor = Object.freeze({
  version: CODEX_PROTOCOL_DESCRIPTOR_VERSION,
  readMethods: READ_METHODS,
  observedNotifications: OBSERVED_NOTIFICATIONS,
  writeMethods: WRITE_METHODS,
  observationMode: "read_only",
});

export type ObservedCodexEventKind = "turn" | "item";
export type ObservedCodexTurnStatus =
  | "started"
  | "completed"
  | "failed"
  | "interrupted"
  | "canceled";
export type ObservedCodexItemStatus = "started" | "completed";

export interface ObservedCodexEvent {
  protocol: typeof CODEX_PROTOCOL_DESCRIPTOR_VERSION;
  kind: ObservedCodexEventKind;
  method: (typeof OBSERVED_NOTIFICATIONS)[number];
  threadId: string;
  turnId: string;
  itemId: string | null;
  status: ObservedCodexTurnStatus | ObservedCodexItemStatus;
  itemType: string | null;
  errorCode: string | null;
  error: string | null;
  at: number;
}

const ID_LIMIT = 256;
const ITEM_TYPE_LIMIT = 128;
const ERROR_LIMIT = 500;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;
const TURN_STATUSES = new Set<ObservedCodexTurnStatus>([
  "completed",
  "failed",
  "interrupted",
  "canceled",
]);

function boundedString(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > limit || CONTROL_CHARACTERS.test(trimmed)) return null;
  return trimmed;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function epochMs(value: unknown, now: number): number {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return now;
  return raw >= 1e11 ? Math.round(raw) : Math.round(raw * 1000);
}

function errorCodeOf(value: unknown): string | null {
  if (typeof value === "string") return boundedString(value, 80);
  const record = recordOf(value);
  if (!record) return null;
  const firstKey = Object.keys(record)[0];
  return firstKey ? boundedString(firstKey, 80) : null;
}

function errorMessageOf(value: unknown): string | null {
  const record = recordOf(value);
  const message = boundedString(record?.message, ERROR_LIMIT);
  return message ? redactAbsolutePaths(message) : null;
}

function turnObservation(
  method: "turn/started" | "turn/completed",
  params: Record<string, unknown>,
  now: number,
): ObservedCodexEvent | null {
  const threadId = boundedString(params.threadId, ID_LIMIT);
  const turn = recordOf(params.turn);
  const turnId = boundedString(turn?.id ?? params.turnId, ID_LIMIT);
  if (!threadId || !turn || !turnId) return null;

  let status: ObservedCodexTurnStatus;
  if (method === "turn/started") {
    status = "started";
  } else {
    const candidate = boundedString(turn.status, 32);
    if (!candidate || !TURN_STATUSES.has(candidate as ObservedCodexTurnStatus)) return null;
    status = candidate as ObservedCodexTurnStatus;
  }

  const turnError = recordOf(turn.error);
  return {
    protocol: CODEX_PROTOCOL_DESCRIPTOR_VERSION,
    kind: "turn",
    method,
    threadId,
    turnId,
    itemId: null,
    status,
    itemType: null,
    errorCode: status === "failed" ? errorCodeOf(turnError?.codexErrorInfo) : null,
    error: status === "failed" ? errorMessageOf(turn.error) : null,
    at: epochMs(turn.completedAt ?? turn.startedAt, now),
  };
}

function itemObservation(
  method: "item/started" | "item/completed",
  params: Record<string, unknown>,
  now: number,
): ObservedCodexEvent | null {
  const threadId = boundedString(params.threadId, ID_LIMIT);
  const turnId = boundedString(params.turnId, ID_LIMIT);
  const item = recordOf(params.item);
  const itemId = boundedString(item?.id, ID_LIMIT);
  if (!threadId || !turnId || !item || !itemId) return null;
  const status: ObservedCodexItemStatus = method === "item/started" ? "started" : "completed";
  return {
    protocol: CODEX_PROTOCOL_DESCRIPTOR_VERSION,
    kind: "item",
    method,
    threadId,
    turnId,
    itemId,
    status,
    itemType: boundedString(item.type ?? item.itemType, ITEM_TYPE_LIMIT),
    errorCode: null,
    error: null,
    at: epochMs(params.at ?? item.completedAt ?? item.startedAt, now),
  };
}

/**
 * Converts only the frozen, read-only notification subset into a bounded
 * structural observation. Unknown methods, malformed IDs and unsupported
 * statuses are intentionally dropped.
 */
export function observeCodexNotification(
  notification: Notification | null | undefined,
  now = Date.now(),
): ObservedCodexEvent | null {
  if (!notification || typeof notification.method !== "string") return null;
  const params = recordOf(notification.params);
  if (!params) return null;
  switch (notification.method) {
    case "turn/started":
    case "turn/completed":
      return turnObservation(notification.method, params, now);
    case "item/started":
    case "item/completed":
      return itemObservation(notification.method, params, now);
    default:
      return null;
  }
}
