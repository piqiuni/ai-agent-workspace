import { db, inImmediateTransaction } from "./core.js";

export const DELEGATION_WORKER_REVIEW_STATES = [
  "draft",
  "confirmed",
  "abandoned",
  "candidate_created",
] as const;
export type DelegationWorkerReviewState =
  (typeof DELEGATION_WORKER_REVIEW_STATES)[number];

export interface DelegationWorkerReviewRow {
  id: string;
  userId: string;
  delegationId: string;
  executionId: string;
  state: DelegationWorkerReviewState;
  snapshotHash: string;
  treeHash: string;
  sourceBranch: string;
  sourceHead: string;
  workerBranch: string;
  workerBaseCommit: string;
  workerHead: string;
  candidateBranch: string | null;
  candidateCommit: string | null;
  createdAt: number;
  confirmedAt: number | null;
  abandonedAt: number | null;
  candidateAt: number | null;
  error: string | null;
}

/** Parse one persisted Worker review without accepting malformed state. */
export function rowToDelegationWorkerReview(
  row: Record<string, unknown>,
): DelegationWorkerReviewRow {
  const state = String(row.state);
  if (!DELEGATION_WORKER_REVIEW_STATES.includes(state as DelegationWorkerReviewState)) {
    throw new TypeError("delegation Worker review has an invalid state");
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    delegationId: String(row.delegation_id),
    executionId: String(row.execution_id),
    state: state as DelegationWorkerReviewState,
    snapshotHash: String(row.snapshot_hash),
    treeHash: String(row.tree_hash),
    sourceBranch: String(row.source_branch),
    sourceHead: String(row.source_head),
    workerBranch: String(row.worker_branch),
    workerBaseCommit: String(row.worker_base_commit),
    workerHead: String(row.worker_head),
    candidateBranch:
      row.candidate_branch == null ? null : String(row.candidate_branch),
    candidateCommit:
      row.candidate_commit == null ? null : String(row.candidate_commit),
    createdAt: Number(row.created_at),
    confirmedAt: row.confirmed_at == null ? null : Number(row.confirmed_at),
    abandonedAt: row.abandoned_at == null ? null : Number(row.abandoned_at),
    candidateAt: row.candidate_at == null ? null : Number(row.candidate_at),
    error: row.error == null ? null : String(row.error),
  };
}

export interface DelegationWorkerReviewInsert {
  id: string;
  userId: string;
  delegationId: string;
  executionId: string;
  snapshotHash: string;
  treeHash: string;
  sourceBranch: string;
  sourceHead: string;
  workerBranch: string;
  workerBaseCommit: string;
  workerHead: string;
}

export function insertDelegationWorkerReview(
  input: DelegationWorkerReviewInsert,
  now = Date.now(),
): DelegationWorkerReviewRow | null {
  return inImmediateTransaction(() => {
    const cleanup = db.prepare(
      `SELECT worktree_cleanup_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ?`,
    ).get(input.userId, input.executionId) as
      | { worktree_cleanup_json: unknown }
      | undefined;
    if (!cleanup || cleanup.worktree_cleanup_json !== null) return null;
    db.prepare(
      `INSERT INTO delegation_worker_reviews
         (id, user_id, delegation_id, execution_id, state, snapshot_hash, tree_hash,
          source_branch, source_head, worker_branch, worker_base_commit, worker_head,
          created_at)
       VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.userId,
      input.delegationId,
      input.executionId,
      input.snapshotHash,
      input.treeHash,
      input.sourceBranch,
      input.sourceHead,
      input.workerBranch,
      input.workerBaseCommit,
      input.workerHead,
      now,
    );
    const review = getDelegationWorkerReview(input.userId, input.id);
    if (!review) throw new Error("delegation Worker review insert was not persisted");
    return review;
  });
}

export function getDelegationWorkerReview(
  userId: string,
  id: string,
): DelegationWorkerReviewRow | null {
  const row = db
    .prepare(
      `SELECT * FROM delegation_worker_reviews
       WHERE user_id = ? AND id = ?`,
    )
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToDelegationWorkerReview(row) : null;
}

export function getLatestDelegationWorkerReview(
  userId: string,
  delegationId: string,
  executionId: string,
): DelegationWorkerReviewRow | null {
  const row = db
    .prepare(
      `SELECT * FROM delegation_worker_reviews
       WHERE user_id = ? AND delegation_id = ? AND execution_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
    )
    .get(userId, delegationId, executionId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToDelegationWorkerReview(row) : null;
}

export function hasActiveDelegationWorkerReview(
  userId: string,
  delegationId: string,
  executionId: string,
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM delegation_worker_reviews
         WHERE user_id = ? AND delegation_id = ? AND execution_id = ?
           AND state IN ('draft', 'confirmed')
         LIMIT 1`,
      )
      .get(userId, delegationId, executionId),
  );
}

/**
 * One-shot draft -> confirmed transition. The expected Git identities are part
 * of the CAS predicate so a stale confirmation cannot overwrite a newer review
 * snapshot even if another caller wins the race between validation and write.
 */
export function confirmDelegationWorkerReview(
  userId: string,
  id: string,
  executionId: string,
  expected: {
    treeHash: string;
    sourceHead: string;
    workerHead: string;
  },
  now = Date.now(),
): DelegationWorkerReviewRow | null {
  return inImmediateTransaction(() => {
    const result = db.prepare(
      `UPDATE delegation_worker_reviews
       SET state = 'confirmed', confirmed_at = ?, error = NULL
       WHERE user_id = ? AND id = ? AND state = 'draft'
         AND tree_hash = ? AND source_head = ? AND worker_head = ?
         AND NOT EXISTS (
           SELECT 1 FROM delegation_runtime_runs
           WHERE user_id = ? AND execution_id = ?
             AND worktree_cleanup_json IS NOT NULL
         )`,
    ).run(
      now,
      userId,
      id,
      expected.treeHash,
      expected.sourceHead,
      expected.workerHead,
      userId,
      executionId,
    );
    return Number(result.changes) === 1
      ? getDelegationWorkerReview(userId, id)
      : null;
  });
}

export function abandonDelegationWorkerReview(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationWorkerReviewRow | null {
  return inImmediateTransaction(() => {
    const result = db.prepare(
      `UPDATE delegation_worker_reviews
       SET state = 'abandoned', abandoned_at = ?
       WHERE user_id = ? AND id = ? AND state IN ('draft', 'confirmed')`,
    ).run(now, userId, id);
    return Number(result.changes) === 1
      ? getDelegationWorkerReview(userId, id)
      : null;
  });
}

export function markDelegationWorkerReviewCandidate(
  userId: string,
  id: string,
  candidateBranch: string,
  candidateCommit: string,
  now = Date.now(),
): DelegationWorkerReviewRow | null {
  return inImmediateTransaction(() => {
    const result = db.prepare(
      `UPDATE delegation_worker_reviews
       SET state = 'candidate_created', candidate_branch = ?, candidate_commit = ?,
           candidate_at = ?, error = NULL
       WHERE user_id = ? AND id = ? AND state = 'confirmed'
         AND candidate_branch IS NULL AND candidate_commit IS NULL`,
    ).run(candidateBranch, candidateCommit, now, userId, id);
    return Number(result.changes) === 1
      ? getDelegationWorkerReview(userId, id)
      : null;
  });
}

/** Persist a bounded, path-free diagnostic after a failed explicit operation. */
export function recordDelegationWorkerReviewError(
  userId: string,
  id: string,
  error: string,
): void {
  const bounded = error.trim().slice(0, 500);
  db.prepare(
    `UPDATE delegation_worker_reviews
     SET error = ?
     WHERE user_id = ? AND id = ?`,
  ).run(bounded || "review_operation_failed", userId, id);
}
