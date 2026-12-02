import type {
  DelegationAcceptanceProfileId,
  DelegationCleanupState,
  DelegationDispatchState,
  DelegationExecutionState,
  DelegationQueueExecutionStatus,
  DelegationPermission,
  DelegationPlan,
  DelegationReviewState,
  DelegationState,
  ProviderId,
} from "../contracts.js";
import {
  DELEGATION_RUNTIME_STATES,
  assertUsableProviderRuntimeCapabilities,
  canTransitionRuntime,
  DelegationRuntimeError,
  type DelegationRuntimeInsert,
  type DelegationRuntimeResult,
  type DelegationRuntimeRun,
  type DelegationRuntimeState,
  type DelegationRuntimeTransition,
  type ProviderRuntimeCapabilityEvidenceV1,
} from "../delegationRuntime.js";
import {
  DEFAULT_DELEGATION_ADMISSION_LIMITS,
  DelegationAdmissionError,
} from "../delegationAdmission.js";
import {
  db,
  dbDiagnosticCode,
  inImmediateTransaction,
  logDbDiagnostic,
  rollbackAndRethrow,
} from "./core.js";
import {
  getHostRuntimeCapabilityEvidence,
  sameProviderRuntimeCapabilityEvidence,
} from "./hosts.js";

export interface DelegationRow
  extends Omit<DelegationPlan, "acceptanceProfiles" | "acceptanceExecution"> {
  userId: string;
  /** Stored controlled profile IDs; public projections add version/status. */
  acceptanceProfileIds: DelegationAcceptanceProfileId[];
}

function rowToDelegation(row: Record<string, unknown>): DelegationRow {
  let acceptanceCommands: string[] = [];
  try {
    const parsed = JSON.parse(String(row.acceptance_commands)) as unknown;
    if (Array.isArray(parsed)) acceptanceCommands = parsed.map((entry) => String(entry));
  } catch (error) {
    acceptanceCommands = [];
    logDbDiagnostic("row_delegation_acceptance_commands", dbDiagnosticCode(error));
  }
  let acceptanceProfileIds: DelegationAcceptanceProfileId[] = [];
  try {
    const parsed = JSON.parse(String(row.acceptance_profiles ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      acceptanceProfileIds = parsed
        .filter((entry) => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0) as DelegationAcceptanceProfileId[];
    }
  } catch (error) {
    acceptanceProfileIds = [];
    logDbDiagnostic("row_delegation_acceptance_profiles", dbDiagnosticCode(error));
  }
  let dependsOn: string[] = [];
  try {
    const parsed = JSON.parse(String(row.depends_on ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      dependsOn = parsed.filter((entry) => typeof entry === "string");
    }
  } catch (error) {
    dependsOn = [];
    logDbDiagnostic("row_delegation_depends_on", dbDiagnosticCode(error));
  }
  return {
    id: String(row.id),
    userId: String(row.user_id),
    sourceAgentId: String(row.source_agent_id),
    sourceAgentName: String(row.source_agent_name ?? ""),
    sourceHostId: row.source_host_id == null ? null : String(row.source_host_id),
    sourceSessionId: row.source_session_id == null ? null : String(row.source_session_id),
    targetProviderId: String(row.target_provider) as ProviderId,
    targetHostId: String(row.target_host_id),
    targetWorkspaceId: String(row.target_workspace_id),
    targetWorkspaceRoot: String(row.target_workspace_root),
    taskPrompt: String(row.task_prompt ?? ""),
    permission: String(row.permission) as DelegationPermission,
    acceptanceProfileIds,
    acceptanceCommands,
    dependsOn,
    status: String(row.status) as DelegationState,
    timeoutSeconds: Number(row.timeout_seconds),
    expiresAt: Number(row.expires_at),
    canceledAt: row.canceled_at == null ? null : Number(row.canceled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    executionMode: "preview_only",
    worktreeCreation: false,
  };
}

export type DelegationInsert = Omit<
  DelegationRow,
  "createdAt" | "updatedAt" | "dependsOn" | "acceptanceProfileIds" | "taskPrompt"
> & {
  taskPrompt?: string;
  dependsOn?: string[];
  acceptanceProfileIds?: DelegationAcceptanceProfileId[];
};

export function insertDelegation(input: DelegationInsert): DelegationRow {
  const now = Date.now();
  db.prepare(
    `INSERT INTO delegations
      (id, user_id, source_agent_id, source_host_id, source_session_id,
       target_provider, target_host_id,
       target_workspace_id, target_workspace_root, task_prompt, permission,
       acceptance_commands, acceptance_profiles, depends_on, status,
       timeout_seconds, expires_at, canceled_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.userId,
    input.sourceAgentId,
    input.sourceHostId ?? null,
    input.sourceSessionId ?? null,
    input.targetProviderId,
    input.targetHostId,
    input.targetWorkspaceId,
    input.targetWorkspaceRoot,
    input.taskPrompt ?? "",
    input.permission,
    JSON.stringify(input.acceptanceCommands),
    JSON.stringify(input.acceptanceProfileIds ?? []),
    JSON.stringify(input.dependsOn ?? []),
    input.status,
    input.timeoutSeconds,
    input.expiresAt,
    input.canceledAt,
    now,
    now,
  );
  return {
    ...input,
    sourceHostId: input.sourceHostId ?? null,
    sourceSessionId: input.sourceSessionId ?? null,
    taskPrompt: input.taskPrompt ?? "",
    acceptanceProfileIds: [...(input.acceptanceProfileIds ?? [])],
    dependsOn: [...(input.dependsOn ?? [])],
    createdAt: now,
    updatedAt: now,
  };
}

function delegationSelect(where: string): string {
  return `SELECT delegations.*, agents.name AS source_agent_name
          FROM delegations
          JOIN agents ON agents.id = delegations.source_agent_id
          WHERE ${where}`;
}

export function getDelegation(userId: string, id: string): DelegationRow | null {
  const row = db
    .prepare(delegationSelect("delegations.user_id = ? AND delegations.id = ?"))
    .get(userId, id) as Record<string, unknown> | undefined;
  return row ? rowToDelegation(row) : null;
}

export function listDelegations(userId: string): DelegationRow[] {
  const rows = db
    .prepare(delegationSelect("delegations.user_id = ? ORDER BY delegations.created_at DESC"))
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegation);
}

export function listDelegationRuns(userId: string): DelegationRunRow[] {
  const rows = db
    .prepare("SELECT * FROM delegation_runs WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationRun);
}

function assertDelegationRuntimeCapacity(
  userId: string,
  hostId: string,
  workspaceId: string,
): void {
  const usage = db.prepare(
    `WITH active_executions AS (
       SELECT delegation.id, delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_runs AS legacy
         ON legacy.user_id = delegation.user_id AND legacy.delegation_id = delegation.id
       WHERE delegation.user_id = ?
         AND (
           legacy.status IN ('queued', 'running')
           OR legacy.error_code = 'operation_outcome_unknown'
         )
       UNION
       SELECT delegation.id, delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_runtime_runs AS runtime
         ON runtime.user_id = delegation.user_id AND runtime.delegation_id = delegation.id
       WHERE delegation.user_id = ?
         AND runtime.state IN ('queued', 'dispatching', 'running', 'cancel_requested', 'outcome_unknown')
     )
     SELECT COUNT(*) AS global_count,
            SUM(CASE WHEN target_host_id = ? THEN 1 ELSE 0 END) AS host_count,
            SUM(CASE WHEN target_workspace_id = ? THEN 1 ELSE 0 END) AS workspace_count
     FROM active_executions`,
  ).get(userId, userId, hostId, workspaceId) as {
    global_count: number;
    host_count: number | null;
    workspace_count: number | null;
  };
  if (Number(usage.global_count) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxParallel) {
    throw new DelegationAdmissionError("global_capacity");
  }
  if (Number(usage.host_count ?? 0) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerHost) {
    throw new DelegationAdmissionError("host_capacity");
  }
  if (Number(usage.workspace_count ?? 0) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerWorkspace) {
    throw new DelegationAdmissionError("workspace_capacity");
  }
}

function mergeDelegationQueueExecutionStatus(
  current: DelegationQueueExecutionStatus | undefined,
  incoming: DelegationQueueExecutionStatus,
): DelegationQueueExecutionStatus {
  if (!current) return incoming;
  if (current === "outcome_unknown" || incoming === "outcome_unknown") {
    return "outcome_unknown";
  }
  const reservesCapacity = (status: DelegationQueueExecutionStatus): boolean =>
    status === "queued"
    || status === "dispatching"
    || status === "running"
    || status === "cancel_requested";
  if (reservesCapacity(incoming)) return incoming;
  if (reservesCapacity(current)) return current;
  return incoming;
}

export function listDelegationQueueExecutionStatuses(
  userId: string,
): Map<string, DelegationQueueExecutionStatus> {
  const statuses = new Map<string, DelegationQueueExecutionStatus>();
  for (const run of listDelegationRuns(userId)) {
    const status = run.errorCode === "operation_outcome_unknown"
      ? "outcome_unknown"
      : run.status;
    statuses.set(
      run.delegationId,
      mergeDelegationQueueExecutionStatus(statuses.get(run.delegationId), status),
    );
  }
  for (const run of listDelegationRuntimeRuns(userId)) {
    statuses.set(
      run.delegationId,
      mergeDelegationQueueExecutionStatus(statuses.get(run.delegationId), run.state),
    );
  }
  return statuses;
}

export function expireDelegationPlans(userId: string, now = Date.now()): number {
  const result = db
    .prepare(
      `UPDATE delegations
       SET status = 'expired', updated_at = ?
       WHERE user_id = ? AND status = 'planned' AND expires_at <= ?`,
    )
    .run(now, userId, now);
  return Number(result.changes);
}

export function cancelDelegation(
  userId: string,
  id: string,
  now = Date.now(),
): DelegationRow | null {
  const result = db.prepare(
    `UPDATE delegations
     SET status = 'canceled', canceled_at = ?, updated_at = ?
     WHERE user_id = ? AND id = ? AND status = 'planned' AND expires_at > ?
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runs AS legacy
         WHERE legacy.user_id = delegations.user_id
           AND legacy.delegation_id = delegations.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runtime_runs AS runtime
         WHERE runtime.user_id = delegations.user_id
           AND runtime.delegation_id = delegations.id
       )`,
  ).run(now, now, userId, id, now);
  return Number(result.changes) === 1 ? getDelegation(userId, id) : null;
}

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

function rowToDelegationRuntimeRun(row: Record<string, unknown>): DelegationRuntimeRun {
  let result: DelegationRuntimeResult | null = null;
  if (row.result_json != null) {
    try {
      const parsed = JSON.parse(String(row.result_json)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        result = parsed as DelegationRuntimeResult;
      }
    } catch (error) {
      result = null;
      logDbDiagnostic("row_delegation_runtime_result", dbDiagnosticCode(error));
    }
  }
  let capabilityEvidence: ProviderRuntimeCapabilityEvidenceV1 | null = null;
  if (row.capability_evidence_json != null) {
    try {
      capabilityEvidence = assertUsableProviderRuntimeCapabilities(
        JSON.parse(String(row.capability_evidence_json)),
        {
          providerId: String(row.provider_id) as ProviderId,
          hostId: String(row.host_id),
        },
        { allowTestFixture: true, allowStale: true },
      );
    } catch (error) {
      capabilityEvidence = null;
      logDbDiagnostic("row_delegation_runtime_capabilities", dbDiagnosticCode(error));
    }
  }
  return {
    executionId: String(row.execution_id),
    userId: String(row.user_id),
    delegationId: String(row.delegation_id),
    providerId: String(row.provider_id) as ProviderId,
    hostId: String(row.host_id),
    workspaceId: String(row.workspace_id),
    state: String(row.state) as DelegationRuntimeState,
    revision: Number(row.revision),
    cancelEpoch: Number(row.cancel_epoch),
    nativeRunId: row.native_run_id == null ? null : String(row.native_run_id),
    adapterVersion: row.adapter_version == null ? null : String(row.adapter_version),
    capabilityEvidence,
    result,
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function getDelegationRuntimeRun(
  userId: string,
  executionId: string,
): DelegationRuntimeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND execution_id = ?",
    )
    .get(userId, executionId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRuntimeRun(row) : null;
}

export function getLatestDelegationRuntimeRun(
  userId: string,
  delegationId: string,
): DelegationRuntimeRun | null {
  const row = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? AND delegation_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(userId, delegationId) as Record<string, unknown> | undefined;
  return row ? rowToDelegationRuntimeRun(row) : null;
}

export function listDelegationRuntimeRuns(userId: string): DelegationRuntimeRun[] {
  const rows = db
    .prepare(
      "SELECT * FROM delegation_runtime_runs WHERE user_id = ? ORDER BY created_at DESC",
    )
    .all(userId) as Record<string, unknown>[];
  return rows.map(rowToDelegationRuntimeRun);
}

/**
 * Insert exactly one runtime execution. Only the reservation function may call
 * this after capability, intent, plan, and capacity checks have passed.
 */
function insertDelegationRuntimeRun(
  input: DelegationRuntimeInsert,
): DelegationRuntimeRun | null {
  const now = input.now ?? Date.now();
  const result = db.prepare(
    `INSERT INTO delegation_runtime_runs
       (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
        state, revision, cancel_epoch, adapter_version, capability_evidence_json,
        created_at, updated_at)
     SELECT ?, ?, delegation.id, ?, delegation.target_host_id, delegation.target_workspace_id,
            'queued', 0, ?, ?, ?, ?, ?
     FROM delegations AS delegation
     JOIN hosts AS host
       ON host.id = delegation.target_host_id AND host.user_id = delegation.user_id
     JOIN workspaces AS workspace
       ON workspace.id = delegation.target_workspace_id
       AND workspace.user_id = delegation.user_id
       AND workspace.host_id = host.id
     WHERE delegation.id = ?
       AND delegation.user_id = ?
       AND delegation.target_provider = ?
       AND delegation.target_host_id = ?
       AND delegation.target_workspace_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM delegation_runs AS legacy_run
         WHERE legacy_run.user_id = delegation.user_id
           AND legacy_run.delegation_id = delegation.id
       )
     ON CONFLICT DO NOTHING`,
  ).run(
    input.executionId,
    input.userId,
    input.providerId,
    input.cancelEpoch ?? 0,
    input.adapterVersion,
    input.capabilityEvidence ? JSON.stringify(input.capabilityEvidence) : null,
    now,
    now,
    input.delegationId,
    input.userId,
    input.providerId,
    input.hostId,
    input.workspaceId,
  );
  if (Number(result.changes) !== 1) return null;
  return getDelegationRuntimeRun(input.userId, input.executionId);
}

/**
 * Atomically reserve one fixed-capacity runtime slot and insert its queued row.
 * The transaction ends before any Provider RPC; the row itself reserves the
 * slot while the adapter start request is in flight.
 */
export function reserveDelegationRuntimeRun(
  input: DelegationRuntimeInsert,
): DelegationRuntimeRun | null {
  if (!input.capabilityEvidence) {
    throw new DelegationRuntimeError(
      409,
      "provider_adapter_unverified",
      "runtime capability evidence is required before reserving execution",
    );
  }
  return inImmediateTransaction(() => {
    const now = input.now ?? Date.now();
    const requestedEvidence = assertUsableProviderRuntimeCapabilities(
      input.capabilityEvidence,
      { providerId: input.providerId, hostId: input.hostId, now },
    );
    const currentEvidence = getHostRuntimeCapabilityEvidence(
      input.userId,
      input.hostId,
      input.providerId,
      now,
    );
    if (!currentEvidence || !sameProviderRuntimeCapabilityEvidence(currentEvidence, requestedEvidence)) {
      throw new DelegationRuntimeError(
        409,
        "provider_adapter_unverified",
        "Provider runtime capability evidence changed before execution reservation",
      );
    }
    const capabilityEvidence = assertUsableProviderRuntimeCapabilities(
      currentEvidence,
      { providerId: input.providerId, hostId: input.hostId, now },
    );
    const target = db.prepare(
      `SELECT delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_dispatch_intents AS intent
         ON intent.user_id = delegation.user_id
         AND intent.delegation_id = delegation.id
         AND intent.status = 'confirmed'
       WHERE delegation.user_id = ? AND delegation.id = ?
         AND delegation.status = 'planned' AND delegation.expires_at > ?
         AND delegation.permission <> 'readonly'
         AND delegation.target_provider = ?
         AND delegation.target_host_id = ?
         AND delegation.target_workspace_id = ?`,
    ).get(
      input.userId,
      input.delegationId,
      now,
      input.providerId,
      input.hostId,
      input.workspaceId,
    ) as { target_host_id: string; target_workspace_id: string } | undefined;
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
    return insertDelegationRuntimeRun({ ...input, capabilityEvidence });
  });
}

/**
 * Compare-and-swap one runtime state transition. The caller must present the
 * revision and states it observed; if another writer already moved the row the
 * update changes nothing and returns null. A lost race is never retried here.
 */
export function transitionDelegationRuntimeRun(
  input: DelegationRuntimeTransition,
): DelegationRuntimeRun | null {
  if (input.expectedStates.length === 0) {
    throw new Error("expectedStates may not be empty");
  }
  for (const state of input.expectedStates) {
    if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(state)) {
      throw new Error(`invalid expected runtime state: ${state}`);
    }
    if (!canTransitionRuntime(state, input.nextState)) {
      throw new Error(`invalid runtime transition: ${state} -> ${input.nextState}`);
    }
  }
  if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(input.nextState)) {
    throw new Error(`invalid next runtime state: ${input.nextState}`);
  }

  const now = input.now ?? Date.now();
  const sets = ["state = ?", "revision = revision + 1", "updated_at = ?"];
  const values: (string | number | null)[] = [input.nextState, now];
  const patch = input.patch ?? {};
  if ("nativeRunId" in patch) {
    sets.push("native_run_id = ?");
    values.push(patch.nativeRunId ?? null);
  }
  if ("adapterVersion" in patch) {
    sets.push("adapter_version = ?");
    values.push(patch.adapterVersion ?? null);
  }
  if ("result" in patch) {
    sets.push("result_json = ?");
    values.push(patch.result ? JSON.stringify(patch.result) : null);
  }
  if ("errorCode" in patch) {
    sets.push("error_code = ?");
    values.push(patch.errorCode ?? null);
  }
  if ("error" in patch) {
    sets.push("error = ?");
    values.push(patch.error ?? null);
  }
  if ("cancelEpoch" in patch) {
    sets.push("cancel_epoch = ?");
    values.push(patch.cancelEpoch ?? 0);
  }
  if ("startedAt" in patch) {
    sets.push("started_at = ?");
    values.push(patch.startedAt ?? null);
  }
  if ("endedAt" in patch) {
    sets.push("ended_at = ?");
    values.push(patch.endedAt ?? null);
  }

  values.push(input.userId, input.executionId, input.expectedRevision);
  const statePlaceholders = input.expectedStates.map(() => "?").join(", ");
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET ${sets.join(", ")}
     WHERE user_id = ? AND execution_id = ? AND revision = ? AND state IN (${statePlaceholders})`,
  ).run(...values, ...input.expectedStates);
  if (Number(result.changes) !== 1) return null;
  return getDelegationRuntimeRun(input.userId, input.executionId);
}

/**
 * Gateway restart reconciliation. A runtime execution that has not reached an
 * explicit terminal state is unknown, not successful and not replayable.
 */
export function recoverAbandonedDelegationRuntimeRuns(now = Date.now()): number {
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET state = 'outcome_unknown',
         error_code = 'operation_outcome_unknown',
         error = 'Gateway restarted before the runtime execution reached a terminal state; it was not replayed',
         ended_at = ?, updated_at = ?, revision = revision + 1
     WHERE state IN ('queued', 'dispatching', 'running', 'cancel_requested')`,
  ).run(now, now);
  return Number(result.changes);
}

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
