import crypto from "node:crypto";
import { db } from "./core.js";
import { notifySpeedChanged } from "../usage/speedTracker.js";

export type TurnActivityStatus =
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "canceled"
  | "outcome_unknown";

export interface TurnActivityRow {
  id: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: TurnActivityStatus;
  startedAt: number | null;
  endedAt: number | null;
  updatedAt: number;
}

const TURN_ACTIVITY_HISTORY_LIMIT = 500;

/**
 * Bound one user/Host's terminal turn history. Running rows never participate
 * in this eviction, so an in-flight turn cannot be dropped by history pressure.
 */
function pruneTurnActivityHistory(userId: string, hostId: string): void {
  db.prepare(
    `DELETE FROM turn_activity
     WHERE user_id = ? AND host_id = ?
       AND status <> 'running'
       AND id NOT IN (
         SELECT id FROM turn_activity
         WHERE user_id = ? AND host_id = ?
           AND status <> 'running'
         ORDER BY updated_at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    userId,
    hostId,
    userId,
    hostId,
    TURN_ACTIVITY_HISTORY_LIMIT,
  );
}

/**
 * Persist only explicit Codex turn observations. A started turn can become a
 * terminal state, while a replayed start must never overwrite a terminal row.
 * Disconnects become outcome_unknown rather than completed.
 */
export function recordTurnActivity(input: {
  userId: string;
  hostId: string;
  threadId: string;
  turnId: string;
  status: TurnActivityStatus;
  at: number;
}): void {
  const id = crypto.randomUUID();
  if (input.status === "running") {
    db.prepare(
      `INSERT OR IGNORE INTO turn_activity
        (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
      input.at,
      input.at,
    );
  } else {
    db.prepare(
      `INSERT OR IGNORE INTO turn_activity
        (id, user_id, host_id, thread_id, turn_id, status, started_at, ended_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    ).run(
      id,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
      input.status,
      input.at,
      input.at,
    );
    db.prepare(
      `UPDATE turn_activity
       SET status = ?, ended_at = ?, updated_at = ?
       WHERE user_id = ? AND host_id = ? AND thread_id = ? AND turn_id = ?
         AND status IN ('running', 'outcome_unknown')`,
    ).run(
      input.status,
      input.at,
      input.at,
      input.userId,
      input.hostId,
      input.threadId,
      input.turnId,
    );
  }
  pruneTurnActivityHistory(input.userId, input.hostId);
  notifySpeedChanged(input.userId);
}

export function markHostTurnActivityUnknown(
  userId: string,
  hostId: string,
  now = Date.now(),
): void {
  db.prepare(
    `UPDATE turn_activity
     SET status = 'outcome_unknown', ended_at = ?, updated_at = ?
     WHERE user_id = ? AND host_id = ? AND status = 'running'`,
  ).run(now, now, userId, hostId);
  pruneTurnActivityHistory(userId, hostId);
  notifySpeedChanged(userId);
}

/**
 * Gateway restart reconciliation. Only explicit terminal observations count as
 * completions; interrupted work is not replayed or presented as successful.
 */
export function recoverAbandonedTurnActivity(now = Date.now()): number {
  const groups = db
    .prepare(
      `SELECT user_id, host_id FROM turn_activity WHERE status = 'running'`,
    )
    .all() as Array<{ user_id: string; host_id: string }>;
  const result = db.prepare(
    `UPDATE turn_activity
     SET status = 'outcome_unknown', ended_at = ?, updated_at = ?
     WHERE status = 'running'`,
  ).run(now, now);
  for (const group of groups) {
    pruneTurnActivityHistory(group.user_id, group.host_id);
  }
  return Number(result.changes);
}

function rowToTurnActivity(row: Record<string, unknown>): TurnActivityRow {
  return {
    id: String(row.id),
    hostId: String(row.host_id),
    threadId: String(row.thread_id),
    turnId: String(row.turn_id),
    status: String(row.status) as TurnActivityStatus,
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listTurnActivity(
  userId: string,
  options: {
    hostId?: string;
    status?: TurnActivityStatus;
    limit?: number;
  } = {},
): TurnActivityRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  const filters = ["user_id = ?"];
  const values: (string | number)[] = [userId];
  if (options.hostId) {
    filters.push("host_id = ?");
    values.push(options.hostId);
  }
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  values.push(limit);
  const rows = db
    .prepare(
      `SELECT * FROM turn_activity
       WHERE ${filters.join(" AND ")}
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
    )
    .all(...values);
  return (rows as Record<string, unknown>[]).map(rowToTurnActivity);
}

export function countTurnActivity(
  userId: string,
  options: { hostId?: string; status?: TurnActivityStatus } = {},
): number {
  const filters = ["user_id = ?"];
  const values: string[] = [userId];
  if (options.hostId) {
    filters.push("host_id = ?");
    values.push(options.hostId);
  }
  if (options.status) {
    filters.push("status = ?");
    values.push(options.status);
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM turn_activity
       WHERE ${filters.join(" AND ")}`,
    )
    .get(...values);
  return row?.count == null ? 0 : Number(row.count);
}

export function clearFailedTurnActivity(userId: string, hostId?: string): number {
  const info = hostId
    ? db
        .prepare(
          "DELETE FROM turn_activity WHERE user_id = ? AND host_id = ? AND status = 'failed'",
        )
        .run(userId, hostId)
    : db
        .prepare("DELETE FROM turn_activity WHERE user_id = ? AND status = 'failed'")
        .run(userId);
  return Number(info.changes ?? 0);
}
