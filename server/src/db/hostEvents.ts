import crypto from "node:crypto";
import { db } from "./core.js";

export type HostEventStatus = "online" | "offline" | "auth-required";

export interface HostEventRow {
  id: string;
  userId: string;
  hostId: string;
  status: HostEventStatus;
  previousStatus: string | null;
  errorKind: string | null;
  error: string | null;
  at: number;
}

const HOST_EVENT_HISTORY_LIMIT = 200;
const HOST_EVENT_ERROR_LIMIT = 500;

/**
 * Append one settled Host lifecycle transition. Repeated observations of the
 * same status are not recorded by HostConnection; this table stores history,
 * not polling traffic. History is bounded per Host so a long-lived Gateway
 * cannot grow it without limit.
 */
export function recordHostEvent(input: {
  userId: string;
  hostId: string;
  status: HostEventStatus;
  previousStatus: HostEventStatus | "unknown" | null;
  errorKind: string | null;
  error: string | null;
}): HostEventRow {
  const at = Date.now();
  const id = crypto.randomUUID();
  const error = input.error ? input.error.slice(0, HOST_EVENT_ERROR_LIMIT) : null;
  db.prepare(
    `INSERT INTO host_events
      (id, user_id, host_id, status, previous_status, error_kind, error, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.hostId,
    input.status,
    input.previousStatus,
    input.errorKind,
    error,
    at,
  );
  db.prepare(
    `DELETE FROM host_events
     WHERE user_id = ? AND host_id = ?
       AND id NOT IN (
         SELECT id FROM host_events
         WHERE user_id = ? AND host_id = ?
         ORDER BY at DESC, id DESC
         LIMIT ?
       )`,
  ).run(
    input.userId,
    input.hostId,
    input.userId,
    input.hostId,
    HOST_EVENT_HISTORY_LIMIT,
  );
  return {
    id,
    userId: input.userId,
    hostId: input.hostId,
    status: input.status,
    previousStatus: input.previousStatus,
    errorKind: input.errorKind,
    error,
    at,
  };
}

function rowToHostEvent(row: Record<string, unknown>): HostEventRow {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    hostId: String(row.host_id),
    status: String(row.status) as HostEventStatus,
    previousStatus: row.previous_status == null ? null : String(row.previous_status),
    errorKind: row.error_kind == null ? null : String(row.error_kind),
    error: row.error == null ? null : String(row.error),
    at: Number(row.at),
  };
}

export function listHostEvents(
  userId: string,
  options: { hostId?: string; limit?: number } = {},
): HostEventRow[] {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const rows = options.hostId
    ? db
        .prepare(
          `SELECT * FROM host_events
           WHERE user_id = ? AND host_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, options.hostId, limit)
    : db
        .prepare(
          `SELECT * FROM host_events
           WHERE user_id = ?
           ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .all(userId, limit);
  return (rows as Record<string, unknown>[]).map(rowToHostEvent);
}
