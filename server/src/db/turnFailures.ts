import crypto from "node:crypto";
import { db } from "./core.js";

export interface TurnFailureRow {
  id: string;
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: "failed";
  errorCode: string | null;
  error: string | null;
  at: number;
}

const TURN_FAILURE_HISTORY_LIMIT = 200;
const TURN_FAILURE_ERROR_LIMIT = 500;

/**
 * Append one explicit Provider terminal turn failure. The unique key makes a
 * replayed `turn/completed` notification a no-op; this table is history, not a
 * session status cache. History is bounded per Host.
 */
export function recordTurnFailure(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  errorCode: string | null;
  error: string | null;
  at: number;
}): void {
  const id = crypto.randomUUID();
  const error = input.error ? input.error.slice(0, TURN_FAILURE_ERROR_LIMIT) : null;
  db.prepare(
    `INSERT OR IGNORE INTO turn_failures
      (id, user_id, host_id, thread_id, turn_id, status, error_code, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.hostId,
    input.threadId,
    input.turnId,
    "failed",
    input.errorCode,
    error,
    input.at,
  );
  db.prepare(
    `DELETE FROM turn_failures
     WHERE user_id = ? AND host_id = ?
       AND id NOT IN (
         SELECT id FROM turn_failures
         WHERE user_id = ? AND host_id = ?
         ORDER BY at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    input.userId,
    input.hostId,
    input.userId,
    input.hostId,
    TURN_FAILURE_HISTORY_LIMIT,
  );
}

function rowToTurnFailure(row: Record<string, unknown>): TurnFailureRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    status: String(row.status) as "failed",
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    at: Number(row.at),
  };
}

export function listTurnFailures(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): TurnFailureRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM turn_failures
           WHERE user_id = ? AND host_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM turn_failures
           WHERE user_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map(rowToTurnFailure);
}

export function clearTurnFailures(userId: string, hostId?: string): number {
  const info = hostId
    ? db
        .prepare("DELETE FROM turn_failures WHERE user_id = ? AND host_id = ?")
        .run(userId, hostId)
    : db.prepare("DELETE FROM turn_failures WHERE user_id = ?").run(userId);
  return Number(info.changes ?? 0);
}
