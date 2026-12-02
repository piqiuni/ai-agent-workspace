import {
  db,
  inImmediateTransaction,
} from "./db/core.js";
import type {
  DelegationRuntimeState,
  DelegationRuntimeResult,
} from "./delegationRuntime.js";
import {
  canTransitionRuntime,
  DELEGATION_RUNTIME_STATES,
} from "./delegationRuntime.js";

export const CODEX_WORKER_ADAPTER_VERSION = "codex-exec-worker-v1";

export interface CodexWorkerWorktreeCleanup {
  cleanedAt: number;
  branch: string;
  removed: boolean;
}

export interface CodexWorkerRun {
  executionId: string;
  userId: string;
  delegationId: string;
  providerId: string;
  hostId: string;
  workspaceId: string;
  state: DelegationRuntimeState;
  revision: number;
  cancelEpoch: number;
  nativeRunId: string | null;
  adapterVersion: string | null;
  result: DelegationRuntimeResult | null;
  worktreeCleanup: CodexWorkerWorktreeCleanup | null;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function parseResult(value: unknown): DelegationRuntimeResult | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as DelegationRuntimeResult)
      : null;
  } catch {
    return null;
  }
}

function parseWorktreeCleanup(value: unknown): CodexWorkerWorktreeCleanup | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.cleanedAt !== "number" ||
      !Number.isSafeInteger(record.cleanedAt) ||
      record.cleanedAt <= 0 ||
      typeof record.branch !== "string" ||
      record.branch.length === 0 ||
      record.branch.length > 256 ||
      typeof record.removed !== "boolean"
    ) {
      return null;
    }
    return {
      cleanedAt: record.cleanedAt,
      branch: record.branch,
      removed: record.removed,
    };
  } catch {
    return null;
  }
}

function rowToWorker(row: Record<string, unknown>): CodexWorkerRun {
  return {
    executionId: String(row.execution_id),
    userId: String(row.user_id),
    delegationId: String(row.delegation_id),
    providerId: String(row.provider_id),
    hostId: String(row.host_id),
    workspaceId: String(row.workspace_id),
    state: String(row.state) as DelegationRuntimeState,
    revision: Number(row.revision),
    cancelEpoch: Number(row.cancel_epoch),
    nativeRunId: row.native_run_id == null ? null : String(row.native_run_id),
    adapterVersion: row.adapter_version == null ? null : String(row.adapter_version),
    result: parseResult(row.result_json),
    worktreeCleanup: parseWorktreeCleanup(row.worktree_cleanup_json),
    errorCode: row.error_code == null ? null : String(row.error_code),
    error: row.error == null ? null : String(row.error),
    startedAt: row.started_at == null ? null : Number(row.started_at),
    endedAt: row.ended_at == null ? null : Number(row.ended_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export interface ReserveCodexWorkerInput {
  executionId: string;
  userId: string;
  delegationId: string;
  now?: number;
}

/**
 * Reserve the runtime row for the Gateway-hosted `codex exec` worker. This path
 * validates the same delegation/intent/workspace/capacity contracts as the
 * structured runtime, but intentionally does not require app-server capability
 * evidence: the worker is a Gateway child process, not a Provider RPC.
 */
export function reserveCodexWorkerRun(
  input: ReserveCodexWorkerInput,
): CodexWorkerRun | null {
  return inImmediateTransaction(() => {
    const now = input.now ?? Date.now();
    const delegation = db.prepare(
      `SELECT delegation.target_provider, delegation.target_host_id,
              delegation.target_workspace_id, delegation.status,
              delegation.permission, delegation.expires_at,
              host.config
       FROM delegations AS delegation
       JOIN hosts AS host
         ON host.id = delegation.target_host_id
         AND host.user_id = delegation.user_id
       JOIN delegation_dispatch_intents AS intent
         ON intent.user_id = delegation.user_id
         AND intent.delegation_id = delegation.id
         AND intent.status = 'confirmed'
       WHERE delegation.user_id = ? AND delegation.id = ?`,
    ).get(input.userId, input.delegationId) as Record<string, unknown> | undefined;
    if (!delegation) return null;
    if (String(delegation.status) !== "planned") return null;
    if (String(delegation.target_provider) !== "codex") return null;
    if (String(delegation.permission) === "readonly") return null;
    if (Number(delegation.expires_at) <= now) return null;
    try {
      const config = JSON.parse(String(delegation.config ?? "{}")) as {
        enabled?: boolean;
      };
      if (config.enabled === false) return null;
    } catch {
      return null;
    }
    const existing = db.prepare(
      `SELECT 1 FROM delegation_runs WHERE delegation_id = ?
       UNION ALL
       SELECT 1 FROM delegation_runtime_runs
         WHERE delegation_id = ?
           AND state IN ('queued', 'dispatching', 'running', 'cancel_requested', 'succeeded')
       LIMIT 1`,
    ).get(input.delegationId, input.delegationId);
    if (existing) return null;

    const capacity = db.prepare(
      `SELECT
         COUNT(*) AS global_count,
         SUM(CASE WHEN host_id = ? THEN 1 ELSE 0 END) AS host_count,
         SUM(CASE WHEN workspace_id = ? THEN 1 ELSE 0 END) AS workspace_count
       FROM delegation_runtime_runs
       WHERE user_id = ?
         AND state IN ('queued', 'dispatching', 'running', 'cancel_requested')`,
    ).get(
      String(delegation.target_host_id),
      String(delegation.target_workspace_id),
      input.userId,
    ) as {
      global_count: number | bigint;
      host_count: number | bigint;
      workspace_count: number | bigint;
    };
    if (
      Number(capacity.global_count) >= 4 ||
      Number(capacity.host_count) >= 2 ||
      Number(capacity.workspace_count) >= 1
    ) {
      return null;
    }

    const inserted = db.prepare(
      `INSERT INTO delegation_runtime_runs
         (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
          state, revision, cancel_epoch, native_run_id, adapter_version,
          created_at, updated_at)
       VALUES (?, ?, ?, 'codex', ?, ?, 'queued', 0, 0, ?, ?, ?, ?)`,
    ).run(
      input.executionId,
      input.userId,
      input.delegationId,
      String(delegation.target_host_id),
      String(delegation.target_workspace_id),
      input.executionId,
      CODEX_WORKER_ADAPTER_VERSION,
      now,
      now,
    );
    if (Number(inserted.changes) !== 1) return null;
    return getCodexWorkerRun(input.userId, input.executionId);
  });
}

export function getCodexWorkerRun(
  userId: string,
  executionId: string,
): CodexWorkerRun | null {
  const row = db.prepare(
    `SELECT * FROM delegation_runtime_runs
     WHERE user_id = ? AND execution_id = ? AND adapter_version = ?`,
  ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToWorker(row) : null;
}

export function getLatestCodexWorkerRun(
  userId: string,
  delegationId: string,
): CodexWorkerRun | null {
  const row = db.prepare(
    `SELECT * FROM delegation_runtime_runs
     WHERE user_id = ? AND delegation_id = ? AND adapter_version = ?
     ORDER BY created_at DESC LIMIT 1`,
  ).get(userId, delegationId, CODEX_WORKER_ADAPTER_VERSION) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToWorker(row) : null;
}

export function listCodexWorkerRuns(userId: string, limit = 50): CodexWorkerRun[] {
  const rows = db.prepare(
    `SELECT * FROM delegation_runtime_runs
     WHERE user_id = ? AND adapter_version = ?
     ORDER BY created_at DESC
     LIMIT ?`,
  ).all(userId, CODEX_WORKER_ADAPTER_VERSION, Math.min(Math.max(1, limit), 200)) as Record<
    string,
    unknown
  >[];
  return rows.map(rowToWorker);
}

/**
 * Record an explicit cleanup for one terminal Worker run. Cleanup is metadata
 * only: state and revision are intentionally untouched, and a row that is not
 * terminal or was already cleaned is never overwritten.
 */
export function markCodexWorkerWorktreeCleaned(
  userId: string,
  executionId: string,
  cleanup: CodexWorkerWorktreeCleanup,
): CodexWorkerRun | null {
  if (
    !Number.isSafeInteger(cleanup.cleanedAt) ||
    cleanup.cleanedAt <= 0 ||
    !cleanup.branch ||
    cleanup.branch.length > 256
  ) {
    throw new RangeError("invalid worktree cleanup metadata");
  }
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET worktree_cleanup_json = ?
     WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
       AND state IN ('succeeded', 'failed', 'canceled', 'outcome_unknown')
       AND worktree_cleanup_json IS NULL`,
  ).run(
    JSON.stringify({
      cleanedAt: cleanup.cleanedAt,
      branch: cleanup.branch,
      removed: cleanup.removed,
    }),
    userId,
    executionId,
    CODEX_WORKER_ADAPTER_VERSION,
  );
  if (Number(result.changes) !== 1) return null;
  return getCodexWorkerRun(userId, executionId);
}

export interface CodexWorkerTransition {
  userId: string;
  executionId: string;
  expectedRevision: number;
  expectedStates: DelegationRuntimeState[];
  nextState: DelegationRuntimeState;
  patch?: {
    startedAt?: number | null;
    endedAt?: number | null;
    result?: DelegationRuntimeResult | null;
    errorCode?: string | null;
    error?: string | null;
  };
  now?: number;
}

export function transitionCodexWorkerRun(
  input: CodexWorkerTransition,
): CodexWorkerRun | null {
  if (input.expectedStates.length === 0) return null;
  for (const state of input.expectedStates) {
    if (!(DELEGATION_RUNTIME_STATES as readonly string[]).includes(state)) return null;
    if (!canTransitionRuntime(state, input.nextState)) return null;
  }
  const now = input.now ?? Date.now();
  const sets = ["state = ?", "revision = revision + 1", "updated_at = ?"];
  const values: (string | number | null)[] = [input.nextState, now];
  if (input.patch?.startedAt !== undefined) {
    sets.push("started_at = ?");
    values.push(input.patch.startedAt);
  }
  if (input.patch?.endedAt !== undefined) {
    sets.push("ended_at = ?");
    values.push(input.patch.endedAt);
  }
  if (input.patch?.result !== undefined) {
    sets.push("result_json = ?");
    values.push(input.patch.result ? JSON.stringify(input.patch.result) : null);
  }
  if (input.patch?.errorCode !== undefined) {
    sets.push("error_code = ?");
    values.push(input.patch.errorCode);
  }
  if (input.patch?.error !== undefined) {
    sets.push("error = ?");
    values.push(input.patch.error);
  }
  const placeholders = input.expectedStates.map(() => "?").join(", ");
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET ${sets.join(", ")}
     WHERE user_id = ? AND execution_id = ? AND revision = ?
       AND adapter_version = ? AND state IN (${placeholders})`,
  ).run(
    ...values,
    input.userId,
    input.executionId,
    input.expectedRevision,
    CODEX_WORKER_ADAPTER_VERSION,
    ...input.expectedStates,
  );
  if (Number(result.changes) !== 1) return null;
  return getCodexWorkerRun(input.userId, input.executionId);
}
