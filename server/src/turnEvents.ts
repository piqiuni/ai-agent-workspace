import { redactAbsolutePaths } from "./probe.js";
import type { Notification } from "./rpc/transport.js";

export interface TerminalTurnFailure {
  threadId: string;
  turnId: string;
  status: "failed";
  errorCode: string | null;
  error: string | null;
  at: number;
}

const TURN_EVENT_ERROR_LIMIT = 500;
const TURN_EVENT_CODE_LIMIT = 80;

function epochMs(value: unknown, now: number): number {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return now;
  return raw >= 1e11 ? Math.round(raw) : Math.round(raw * 1000);
}

function errorCodeOf(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return value.trim().slice(0, TURN_EVENT_CODE_LIMIT);
  }
  if (value && typeof value === "object") {
    const key = Object.keys(value as Record<string, unknown>)[0];
    if (key) return key.slice(0, TURN_EVENT_CODE_LIMIT);
  }
  return null;
}

/**
 * A Provider terminal failure is only the explicit `turn/completed` notification
 * whose `turn.status` is `failed`. Interrupted, cancelled, missing, or stale
 * session snapshots are not failures and must not be inferred here.
 */
export function terminalTurnFailureFromNotification(
  notification: Notification,
  now = Date.now(),
): TerminalTurnFailure | null {
  if (notification.method !== "turn/completed") return null;
  const params = notification.params;
  const threadId = typeof params.threadId === "string" ? params.threadId : "";
  const turn =
    params.turn && typeof params.turn === "object"
      ? (params.turn as Record<string, unknown>)
      : null;
  if (!threadId || !turn || turn.status !== "failed") return null;
  const turnId = typeof turn.id === "string" ? turn.id : "";
  if (!turnId) return null;

  const error =
    turn.error && typeof turn.error === "object"
      ? (turn.error as Record<string, unknown>)
      : null;
  const message =
    typeof error?.message === "string" && error.message.trim()
      ? redactAbsolutePaths(error.message.trim())!.slice(0, TURN_EVENT_ERROR_LIMIT)
      : null;

  return {
    threadId,
    turnId,
    status: "failed",
    errorCode: errorCodeOf(error?.codexErrorInfo),
    error: message,
    at: epochMs(turn.completedAt, now),
  };
}
