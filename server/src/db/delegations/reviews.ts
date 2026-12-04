import type { DelegationReviewState } from "../../contracts.js";
import { db, dbDiagnosticCode, logDbDiagnostic } from "../core.js";

export interface DelegationReviewRow {
  id: string;
  userId: string;
  aggregationAgentId: string | null;
  aggregationAgentName: string | null;
  maxRounds: number;
  status: DelegationReviewState;
  planIds: string[];
  confirmedAt: number | null;
  canceledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelegationReview(row: Record<string, unknown>): DelegationReviewRow {
  let planIds: string[] = [];
  try {
    const parsed = JSON.parse(String(row.plan_ids ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      planIds = parsed.filter((entry) => typeof entry === "string");
    }
  } catch (error) {
    planIds = [];
    logDbDiagnostic("row_delegation_review_plan_ids", dbDiagnosticCode(error));
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    aggregationAgentId:
      row.aggregation_agent_id == null ? null : String(row.aggregation_agent_id),
    aggregationAgentName:
      row.aggregation_agent_name == null ? null : String(row.aggregation_agent_name),
    maxRounds: Number(row.max_rounds),
    status: String(row.status) as DelegationReviewState,
    planIds,
    confirmedAt: row.confirmed_at == null ? null : Number(row.confirmed_at),
    canceledAt: row.canceled_at == null ? null : Number(row.canceled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function insertDelegationReview(input: {
  id: string;
  userId: string;
  aggregationAgentId: string | null;
  aggregationAgentName: string | null;
  maxRounds: number;
  planIds: string[];
}): DelegationReviewRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO delegation_reviews
      (id, user_id, aggregation_agent_id, aggregation_agent_name, max_rounds,
       status, plan_ids, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'pending_confirmation', ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.aggregationAgentId,
    input.aggregationAgentName,
    input.maxRounds,
    JSON.stringify(input.planIds),
    now,
    now,
  );
  return getDelegationReview(input.userId, input.id)!;
}

export function getDelegationReview(userId: string, id: string): DelegationReviewRow | null {
  const row = db
    .prepare("SELECT * FROM delegation_reviews WHERE user_id = ? AND id = ?")
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToDelegationReview(row) : null;
}

export function listDelegationReviews(userId: string): DelegationReviewRow[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_reviews WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationReview);
}

/**
 * Confirmation is a one-way transition from `pending_confirmation`. Repeating
 * it must not produce a second timestamp or reopen a canceled review.
 */
export function confirmDelegationReview(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationReviewRow | null {
  db.prepare(
    `UPDATE delegation_reviews
     SET status = 'confirmed', confirmed_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ? AND status = 'pending_confirmation'`,
  ).run(now, now, userId, id);
  return getDelegationReview(userId, id);
}

export function cancelDelegationReview(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationReviewRow | null {
  db.prepare(
    `UPDATE delegation_reviews
     SET status = 'canceled', canceled_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ? AND status = 'pending_confirmation'`,
  ).run(now, now, userId, id);
  return getDelegationReview(userId, id);
}
