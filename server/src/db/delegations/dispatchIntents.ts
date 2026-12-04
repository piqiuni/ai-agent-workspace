import type { DelegationDispatchState } from "../../contracts.js";
import { db, dbDiagnosticCode, logDbDiagnostic, rollbackAndRethrow } from "../core.js";

export interface DelegationDispatchIntentRow {
  delegationId: string;
  userId: string;
  status: DelegationDispatchState;
  blockers: string[];
  confirmedAt: number | null;
  canceledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelegationDispatchIntent(
  row: Record<string, unknown>,
): DelegationDispatchIntentRow {
  let blockers: string[] = [];
  try {
    const parsed = JSON.parse(String(row.blockers ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      blockers = parsed.filter((entry) => typeof entry === "string");
    }
  } catch (error) {
    blockers = [];
    logDbDiagnostic("row_delegation_dispatch_blockers", dbDiagnosticCode(error));
  }
  return {
    delegationId: String(row.delegation_id),
    userId: String(row.user_id),
    status: String(row.status) as DelegationDispatchState,
    blockers,
    confirmedAt: row.confirmed_at == null ? null : Number(row.confirmed_at),
    canceledAt: row.canceled_at == null ? null : Number(row.canceled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getDelegationDispatchIntent(
  userId: string,
  delegationId: string,
): DelegationDispatchIntentRow | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_dispatch_intents WHERE user_id = ? AND delegation_id = ?",
    )
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationDispatchIntent(row) : null;
}

export function listDelegationDispatchIntents(
  userId: string,
): DelegationDispatchIntentRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_dispatch_intents WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationDispatchIntent);
}

/** Create one intent per delegation; an existing row is never overwritten. */
export function insertDelegationDispatchIntent(input: {
  delegationId: string;
  userId: string;
  status: DelegationDispatchState;
  blockers: string[];
}): DelegationDispatchIntentRow | null {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO delegation_dispatch_intents
        (delegation_id, user_id, status, blockers, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(delegation_id) DO NOTHING`,
    )
    .run(
      input.delegationId,
      input.userId,
      input.status,
      JSON.stringify(input.blockers),
      now,
      now,
    );
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(input.userId, input.delegationId);
}

export function insertDelegationDispatchIntentsAtomic(input: {
  delegationIds: string[];
  userId: string;
}): DelegationDispatchIntentRow[] {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const insert = db.prepare(
      `INSERT INTO delegation_dispatch_intents
        (delegation_id, user_id, status, blockers, created_at, updated_at)
       VALUES (?, ?, 'queued_for_confirmation', '[]', ?, ?)`,
    );
    for (const delegationId of input.delegationIds) {
      insert.run(delegationId, input.userId, now, now);
    }
    const rows = input.delegationIds.map((delegationId) =>
      getDelegationDispatchIntent(input.userId, delegationId),
    );
    db.exec("COMMIT");
    return rows.filter((row): row is DelegationDispatchIntentRow => row !== null);
  } catch (cause) {
    rollbackAndRethrow(cause);
  }
}

export function confirmDelegationDispatchIntentsAtomic(input: {
  delegationIds: string[];
  userId: string;
}): DelegationDispatchIntentRow[] {
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    const update = db.prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'confirmed', confirmed_at = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ? AND status = 'queued_for_confirmation'`,
    );
    for (const delegationId of input.delegationIds) {
      const result = update.run(now, now, input.userId, delegationId);
      if (Number(result.changes) !== 1) throw new Error("dispatch intent changed");
    }
    const rows = input.delegationIds.map((delegationId) =>
      getDelegationDispatchIntent(input.userId, delegationId),
    );
    db.exec("COMMIT");
    return rows.filter((row): row is DelegationDispatchIntentRow => row !== null);
  } catch (cause) {
    rollbackAndRethrow(cause);
  }
}

/**
 * Confirmation, cancellation and blocking are one-way explicit transitions.
 * They only apply while the intent is still pending; a confirmed or canceled
 * intent can never be reopened by a repeated request.
 */
export function confirmDelegationDispatchIntent(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationDispatchIntentRow | null {
  const result = db
    .prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'confirmed', confirmed_at = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ?
         AND status IN ('queued_for_confirmation', 'blocked')`,
    )
    .run(now, now, userId, delegationId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(userId, delegationId);
}

export function cancelDelegationDispatchIntent(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationDispatchIntentRow | null {
  const result = db
    .prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'canceled', canceled_at = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ?
         AND status IN ('queued_for_confirmation', 'blocked')`,
    )
    .run(now, now, userId, delegationId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(userId, delegationId);
}

export function blockDelegationDispatchIntent(
  userId: string,
  delegationId: string,
  blockers: string[],
  now = Date.now(),
): DelegationDispatchIntentRow | null {
  const result = db
    .prepare(
      `UPDATE delegation_dispatch_intents
       SET status = 'blocked', blockers = ?, updated_at = ?
       WHERE user_id = ? AND delegation_id = ?
         AND status IN ('queued_for_confirmation', 'blocked')`,
    )
    .run(JSON.stringify(blockers), now, userId, delegationId);
  if (Number(result.changes) !== 1) return null;
  return getDelegationDispatchIntent(userId, delegationId);
}
