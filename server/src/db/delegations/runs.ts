import type {
  DelegationCleanupState,
  DelegationExecutionState,
  DelegationPermission,
} from "../../contracts.js";
import { db, dbDiagnosticCode, inImmediateTransaction, logDbDiagnostic } from "../core.js";
import { assertDelegationRuntimeCapacity } from "./capacity.js";

export interface DelegationRunRow {
  delegationId: string;
  userId: string;
  executor: "fixture";
  status: DelegationExecutionState;
  permission: DelegationPermission;
  operationTokenHash: string;
  operationTokenExpiresAt: number;
  baseBranch: string | null;
  baseCommit: string | null;
  branch: string | null;
  worktreePath: string | null;
  diffPatch: string | null;
  diffPatchTruncated: boolean;
  diffStat: string | null;
  changedFiles: string[];
  errorCode: string | null;
  error: string | null;
  cleanupStatus: DelegationCleanupState;
  cleanupRequestedAt: number | null;
  cleanupCompletedAt: number | null;
  cleanupWorktreeRemoved: boolean;
  cleanupBranchRemoved: boolean;
  cleanupError: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function rowToDelegationRun(row: Record<string, unknown>): DelegationRunRow {
  let changedFiles: string[] = [];
  if (row.changed_files != null) {
    try {
      const parsed = JSON.parse(String(row.changed_files)) as unknown;
      if (Array.isArray(parsed)) changedFiles = parsed.map((entry) => String(entry));
    } catch (error) {
      changedFiles = [];
      logDbDiagnostic("row_delegation_run_changed_files", dbDiagnosticCode(error));
    }
  }
  return {
    delegationId: String(row.delegation_id),
    userId: String(row.user_id),
    executor: "fixture",
    status: String(row.status) as DelegationExecutionState,
    permission: String(row.permission) as DelegationPermission,
    operationTokenHash: String(row.operation_token_hash),
    operationTokenExpiresAt: Number(row.operation_token_expires_at),
    baseBranch: row.base_branch == null ? null : String(row.base_branch),
    baseCommit: row.base_commit == null ? null : String(row.base_commit),
    branch: row.branch == null ? null : String(row.branch),
    worktreePath: row.worktree_path == null ? null : String(row.worktree_path),
    diffPatch: row.diff_patch == null ? null : String(row.diff_patch),
    diffPatchTruncated: Number(row.diff_patch_truncated) === 1,
    diffStat: row.diff_stat == null ? null : String(row.diff_stat),
    changedFiles,
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    cleanupStatus: String(row.cleanup_status) as DelegationCleanupState,
    cleanupRequestedAt:
      row.cleanup_requested_at == null ? null : Number(row.cleanup_requested_at),
    cleanupCompletedAt:
      row.cleanup_completed_at == null ? null : Number(row.cleanup_completed_at),
    cleanupWorktreeRemoved: Number(row.cleanup_worktree_removed) === 1,
    cleanupBranchRemoved: Number(row.cleanup_branch_removed) === 1,
    cleanupError: row.cleanup_error == null ? null : String(row.cleanup_error),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function listDelegationRuns(userId: string): DelegationRunRow[] {
  const rows = db
    .prepare("SELECT * FROM delegation_runs WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationRun);
}

export function getDelegationRun(userId: string, delegationId: string): DelegationRunRow | null {
  const row = db
    .prepare("SELECT * FROM delegation_runs WHERE user_id = ? AND delegation_id = ?")
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRun(row) : null;
}

export function insertDelegationRun(input: {
  delegationId: string;
  userId: string;
  permission: DelegationPermission;
  operationTokenHash: string;
  operationTokenExpiresAt: number;
  now?: number;
}): DelegationRunRow | null {
  const now = input.now ?? Date.now();
  return inImmediateTransaction(() => {
    const target = db.prepare(
      `SELECT target_host_id, target_workspace_id
       FROM delegations
       WHERE user_id = ? AND id = ? AND status = 'planned' AND expires_at > ?`,
    ).get(input.userId, input.delegationId, now) as {
      target_host_id: string;
      target_workspace_id: string;
    } | undefined;
    if (!target) return null;
    const existing = db.prepare(
      `SELECT 1 FROM delegation_runs WHERE delegation_id = ?
       UNION ALL
       SELECT 1 FROM delegation_runtime_runs WHERE delegation_id = ?
       LIMIT 1`,
    ).get(input.delegationId, input.delegationId);
    if (existing) return null;

    assertDelegationRuntimeCapacity(
      input.userId,
      target.target_host_id,
      target.target_workspace_id,
    );
    const result = db.prepare(
      `INSERT INTO delegation_runs
        (delegation_id, user_id, executor, status, permission, operation_token_hash,
         operation_token_expires_at, created_at, updated_at)
       SELECT delegation.id, delegation.user_id, 'fixture', 'queued', ?, ?, ?, ?, ?
       FROM delegations AS delegation
       WHERE delegation.id = ? AND delegation.user_id = ?
         AND delegation.status = 'planned' AND delegation.expires_at > ?
         AND NOT EXISTS (
           SELECT 1 FROM delegation_runtime_runs
           WHERE delegation_id = delegation.id
         )
       ON CONFLICT DO NOTHING`,
    ).run(
      input.permission,
      input.operationTokenHash,
      input.operationTokenExpiresAt,
      now,
      now,
      input.delegationId,
      input.userId,
      now,
    );
    return Number(result.changes) === 1
      ? getDelegationRun(input.userId, input.delegationId)
      : null;
  });
}

export function markDelegationRunRunning(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'running', started_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status = 'queued'`,
  ).run(now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function completeDelegationRun(
  userId: string,
  delegationId: string,
  input: {
    baseBranch: string;
    baseCommit: string;
    branch: string;
    worktreePath: string;
    patch: string;
    patchTruncated: boolean;
    stat: string;
    changedFiles: string[];
  },
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'completed_with_diff', base_branch = ?, base_commit = ?, branch = ?,
         worktree_path = ?, diff_patch = ?, diff_patch_truncated = ?, diff_stat = ?,
         changed_files = ?, ended_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status IN ('queued', 'running')`,
  ).run(
    input.baseBranch,
    input.baseCommit,
    input.branch,
    input.worktreePath,
    input.patch,
    input.patchTruncated ? 1 : 0,
    input.stat,
    JSON.stringify(input.changedFiles),
    now,
    now,
    userId,
    delegationId,
  );
  return getDelegationRun(userId, delegationId);
}

export function failDelegationRun(
  userId: string,
  delegationId: string,
  errorCode: string,
  error: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'failed', error_code = ?, error = ?, ended_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status IN ('queued', 'running')`,
  ).run(errorCode, error, now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function cancelDelegationRun(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET status = 'canceled', ended_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND status IN ('queued', 'running')`,
  ).run(now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function beginDelegationRunCleanup(
  userId: string,
  delegationId: string,
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET cleanup_requested_at = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ?
       AND cleanup_status = 'not_requested'
       AND status IN ('failed', 'canceled', 'completed_with_diff')`,
  ).run(now, now, userId, delegationId);
  return getDelegationRun(userId, delegationId);
}

export function finishDelegationRunCleanup(
  userId: string,
  delegationId: string,
  input: {
    status: DelegationCleanupState;
    worktreeRemoved: boolean;
    branchRemoved: boolean;
    error: string | null;
  },
  now = Date.now(),
): DelegationRunRow | null {
  db.prepare(
    `UPDATE delegation_runs
     SET cleanup_status = ?, cleanup_completed_at = ?,
         cleanup_worktree_removed = ?, cleanup_branch_removed = ?,
         cleanup_error = ?, updated_at = ?
     WHERE user_id = ? AND delegation_id = ? AND cleanup_status = 'not_requested'`,
  ).run(
    input.status,
    now,
    input.worktreeRemoved ? 1 : 0,
    input.branchRemoved ? 1 : 0,
    input.error,
    now,
    userId,
    delegationId,
  );
  return getDelegationRun(userId, delegationId);
}

export function recoverAbandonedDelegationRuns(now = Date.now()): number {
  const result = db.prepare(
    `UPDATE delegation_runs
     SET status = 'failed', error_code = 'operation_outcome_unknown',
         error = 'Gateway restarted before execution completed; the worktree was not replayed',
         ended_at = ?, updated_at = ?
     WHERE status IN ('queued', 'running')`,
  ).run(now, now);
  return Number(result.changes);
}
