import { db } from "./core.js";

export interface IdempotencyOperation {
  userId: string;
  operationId: string;
  requestHash: string;
  state: "pending" | "completed" | "unknown";
  responseStatus: number | null;
  responseJson: string | null;
  createdAt: number;
  updatedAt: number;
}

function rowToOperation(row: Record<string, unknown>): IdempotencyOperation {
  return {
    userId: String(row.user_id),
    operationId: String(row.operation_id),
    requestHash: String(row.request_hash),
    state: String(row.state) as IdempotencyOperation["state"],
    responseStatus: row.response_status === null ? null : Number(row.response_status),
    responseJson: row.response_json === null ? null : String(row.response_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getIdempotencyOperation(
  userId: string,
  operationId: string,
): IdempotencyOperation | null {
  const row = db
    .prepare("SELECT * FROM operations WHERE user_id = ? AND operation_id = ?")
    .get(userId, operationId) as Record<string, unknown> | undefined;
  return row ? rowToOperation(row) : null;
}

export function insertIdempotencyOperation(
  userId: string,
  operationId: string,
  requestHash: string,
): boolean {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO operations
       (user_id, operation_id, request_hash, state, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
    )
    .run(userId, operationId, requestHash, now, now);
  return Number(result.changes) === 1;
}

export function completeIdempotencyOperation(
  userId: string,
  operationId: string,
  status: number,
  responseJson: string,
): void {
  db.prepare(
    `UPDATE operations
     SET state = 'completed', response_status = ?, response_json = ?, updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`,
  ).run(status, responseJson, Date.now(), userId, operationId);
}

export function markIdempotencyOperationUnknown(userId: string, operationId: string): void {
  db.prepare(
    `UPDATE operations
     SET state = 'unknown', updated_at = ?
     WHERE user_id = ? AND operation_id = ? AND state = 'pending'`,
  ).run(Date.now(), userId, operationId);
}

export function pruneIdempotencyOperations(before: number): void {
  db.prepare("DELETE FROM operations WHERE updated_at < ?").run(before);
}
