import crypto from "node:crypto";
import { parseTaskId } from "../taskProjection.js";
import { db, inImmediateTransaction } from "./core.js";

export const TASK_OPERATION_ACTIONS = ["cancel_delegation_runtime"] as const;
export type TaskOperationAction = (typeof TASK_OPERATION_ACTIONS)[number];

export const TASK_OPERATION_OUTCOMES = [
  "accepted",
  "rejected",
  "outcome_unknown",
] as const;
export type TaskOperationOutcome = (typeof TASK_OPERATION_OUTCOMES)[number];

export interface TaskOperationRow {
  operationId: string;
  userId: string;
  taskKey: string;
  action: TaskOperationAction;
  outcome: TaskOperationOutcome;
  providerCode: string | null;
  createdAt: number;
  settledAt: number;
}

export interface TaskOperationInsert {
  operationId?: string;
  userId: string;
  taskKey: string;
  action: TaskOperationAction;
  outcome: TaskOperationOutcome;
  providerCode?: string | null;
  createdAt?: number;
  settledAt?: number;
}

export interface DelegationRuntimeTaskIdentity {
  hostId: string;
  delegationId: string;
  executionId: string;
}

const RETENTION_LIMIT = 1_000;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const PROVIDER_CODE_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function validTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function supportedTaskKey(taskKey: string): boolean {
  return parseTaskId(taskKey)?.kind === "delegation_run";
}

function rowToTaskOperation(row: Record<string, unknown>): TaskOperationRow {
  return {
    operationId: String(row.operation_id),
    userId: String(row.user_id),
    taskKey: String(row.task_key),
    action: String(row.action) as TaskOperationAction,
    outcome: String(row.outcome) as TaskOperationOutcome,
    providerCode: row.provider_code == null ? null : String(row.provider_code),
    createdAt: Number(row.created_at),
    settledAt: Number(row.settled_at),
  };
}

/**
 * Retention is part of the append write, so no caller can create an unbounded
 * operation history. It keeps at most 90 days and 1,000 rows per user.
 */
export function pruneTaskOperations(userId: string, now = Date.now()): number {
  const cutoff = now - RETENTION_MS;
  const expired = db
    .prepare("DELETE FROM task_operations WHERE user_id = ? AND created_at < ?")
    .run(userId, cutoff);
  const overflow = db
    .prepare(
      `DELETE FROM task_operations
       WHERE operation_id IN (
         SELECT operation_id
         FROM task_operations
         WHERE user_id = ?
         ORDER BY created_at DESC, operation_id DESC
         LIMIT -1 OFFSET ?
       )`,
    )
    .run(userId, RETENTION_LIMIT);
  return Number(expired.changes) + Number(overflow.changes);
}

export function recordTaskOperation(input: TaskOperationInsert): TaskOperationRow {
  const operationId = input.operationId ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? Date.now();
  const settledAt = input.settledAt ?? createdAt;
  const providerCode = input.providerCode ?? null;
  if (!OPERATION_ID_PATTERN.test(operationId)) {
    throw new Error("task operation ID is invalid");
  }
  if (!supportedTaskKey(input.taskKey)) {
    throw new Error("task operation key is not a supported task identity");
  }
  if (!(TASK_OPERATION_ACTIONS as readonly string[]).includes(input.action)) {
    throw new Error("task operation action is invalid");
  }
  if (!(TASK_OPERATION_OUTCOMES as readonly string[]).includes(input.outcome)) {
    throw new Error("task operation outcome is invalid");
  }
  if (providerCode !== null && !PROVIDER_CODE_PATTERN.test(providerCode)) {
    throw new Error("task operation provider code is invalid");
  }
  if (!validTimestamp(createdAt) || !validTimestamp(settledAt) || settledAt < createdAt) {
    throw new Error("task operation timestamps are invalid");
  }

  return inImmediateTransaction(() => {
    db.prepare(
      `INSERT INTO task_operations
        (operation_id, user_id, task_key, action, outcome, provider_code, created_at, settled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      operationId,
      input.userId,
      input.taskKey,
      input.action,
      input.outcome,
      providerCode,
      createdAt,
      settledAt,
    );
    pruneTaskOperations(input.userId, settledAt);
    const row = db
      .prepare("SELECT * FROM task_operations WHERE user_id = ? AND operation_id = ?")
      .get(input.userId, operationId) as Record<string, unknown> | undefined;
    if (!row) throw new Error("task operation was not retained");
    return rowToTaskOperation(row);
  });
}

/**
 * Minimal unscoped lookup for auditing a cancel attempt that failed ownership
 * or route-identity validation. Callers must not return this identity.
 */
export function getDelegationRuntimeTaskIdentity(
  executionId: string,
): DelegationRuntimeTaskIdentity | null {
  const row = db.prepare(
    `SELECT host_id, delegation_id, execution_id
     FROM delegation_runtime_runs
     WHERE execution_id = ?`,
  ).get(executionId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    hostId: String(row.host_id),
    delegationId: String(row.delegation_id),
    executionId: String(row.execution_id),
  };
}

export function listTaskOperations(
  userId: string,
  taskKey: string,
  limit = 50,
): TaskOperationRow[] {
  if (!supportedTaskKey(taskKey)) return [];
  pruneTaskOperations(userId);
  const boundedLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.trunc(limit), 1), 200)
    : 50;
  const rows = db
    .prepare(
      `SELECT *
       FROM task_operations
       WHERE user_id = ? AND task_key = ?
       ORDER BY created_at DESC, operation_id DESC
       LIMIT ?`,
    )
    .all(userId, taskKey, boundedLimit) as Record<string, unknown>[];
  return rows.map(rowToTaskOperation);
}
