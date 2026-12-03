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
import type {
  CodexWorkerCheckReceipt,
  CodexWorkerChecks,
  WorkerCheckName,
  WorkerCheckStatus,
} from "./delegationWorkerChecks.js";
import {
  parseSummaryReturn,
  type CodexWorkerSummaryReturn,
} from "./delegationWorkerSummaryReturnContract.js";

export const CODEX_WORKER_ADAPTER_VERSION = "codex-exec-worker-v1";

export const CODEX_WORKER_WORKTREE_CLEANUP_STATES = [
  "pending",
  "completed",
  "failed",
] as const;
export type CodexWorkerWorktreeCleanupState =
  (typeof CODEX_WORKER_WORKTREE_CLEANUP_STATES)[number];

export interface CodexWorkerWorktreeCleanup {
  cleanedAt: number;
  branch: string;
  removed: boolean;
  state?: CodexWorkerWorktreeCleanupState;
  claimId?: string;
  errorCode?: string | null;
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
  summaryReturn: CodexWorkerSummaryReturn | null;
  worktreeCleanup: CodexWorkerWorktreeCleanup | null;
  checks: CodexWorkerChecks | null;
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
    const state =
      record.state === undefined ? "completed" : String(record.state);
    const claimId =
      record.claimId === undefined ? undefined : String(record.claimId);
    const errorCode =
      record.errorCode === undefined || record.errorCode === null
        ? null
        : String(record.errorCode);
    if (
      typeof record.cleanedAt !== "number" ||
      !Number.isSafeInteger(record.cleanedAt) ||
      record.cleanedAt <= 0 ||
      typeof record.branch !== "string" ||
      record.branch.length === 0 ||
      record.branch.length > 256 ||
      typeof record.removed !== "boolean" ||
      !CODEX_WORKER_WORKTREE_CLEANUP_STATES.includes(
        state as CodexWorkerWorktreeCleanupState,
      ) ||
      (claimId !== undefined &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          claimId,
        )) ||
      (errorCode !== null &&
        (errorCode.length > 80 || !/^[a-z0-9_]+$/.test(errorCode)))
    ) {
      return null;
    }
    return {
      cleanedAt: record.cleanedAt,
      branch: record.branch,
      removed: record.removed,
      state: state as CodexWorkerWorktreeCleanupState,
      ...(claimId === undefined ? {} : { claimId }),
      errorCode,
    };
  } catch {
    return null;
  }
}

function worktreeCleanupJson(cleanup: CodexWorkerWorktreeCleanup): string {
  return JSON.stringify({
    cleanedAt: cleanup.cleanedAt,
    branch: cleanup.branch,
    removed: cleanup.removed,
    ...(cleanup.state === undefined
      ? { state: "completed" }
      : { state: cleanup.state }),
    ...(cleanup.claimId === undefined ? {} : { claimId: cleanup.claimId }),
    ...(cleanup.errorCode === undefined ? {} : { errorCode: cleanup.errorCode }),
  });
}

function assertWorktreeCleanupMetadata(
  cleanup: CodexWorkerWorktreeCleanup,
): void {
  if (
    !Number.isSafeInteger(cleanup.cleanedAt) ||
    cleanup.cleanedAt <= 0 ||
    !cleanup.branch ||
    cleanup.branch.length > 256 ||
    typeof cleanup.removed !== "boolean" ||
    (cleanup.state !== undefined &&
      !CODEX_WORKER_WORKTREE_CLEANUP_STATES.includes(cleanup.state)) ||
    (cleanup.claimId !== undefined &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        cleanup.claimId,
      )) ||
    (cleanup.errorCode !== undefined &&
      cleanup.errorCode !== null &&
      (cleanup.errorCode.length > 80 ||
        !/^[a-z0-9_]+$/.test(cleanup.errorCode)))
  ) {
    throw new RangeError("invalid worktree cleanup metadata");
  }
}

const WORKER_CHECK_NAMES = new Set<WorkerCheckName>(["typecheck", "unit"]);
const WORKER_CHECK_STATUSES = new Set<WorkerCheckStatus>([
  "passed",
  "failed",
  "timed_out",
  "dependencies_missing",
  "unsupported",
  "error",
]);

function boundedStoredText(value: unknown, maximum = 16 * 1024): string {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= maximum) return text;
  let bounded = Buffer.from(text, "utf8")
    .subarray(0, maximum)
    .toString("utf8");
  while (Buffer.byteLength(bounded, "utf8") > maximum) {
    bounded = bounded.slice(0, -1);
  }
  return bounded;
}

function parseCheckReceipt(
  check: WorkerCheckName,
  value: unknown,
): CodexWorkerCheckReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const receipt = value as Record<string, unknown>;
  if (
    receipt.check !== check ||
    typeof receipt.status !== "string" ||
    !WORKER_CHECK_STATUSES.has(String(receipt.status) as WorkerCheckStatus) ||
    typeof receipt.command !== "string" ||
    (receipt.transport !== "local" && receipt.transport !== "ssh") ||
    (receipt.dependencySource !== null &&
      receipt.dependencySource !== "worktree" &&
      receipt.dependencySource !== "source") ||
    typeof receipt.timeoutMs !== "number" ||
    !Number.isSafeInteger(receipt.timeoutMs) ||
    Number(receipt.timeoutMs) < 0 ||
    (receipt.exitCode !== null &&
      (typeof receipt.exitCode !== "number" ||
        !Number.isSafeInteger(receipt.exitCode) ||
        receipt.exitCode < 0)) ||
    typeof receipt.durationMs !== "number" ||
    !Number.isSafeInteger(receipt.durationMs) ||
    Number(receipt.durationMs) < 0 ||
    typeof receipt.executedAt !== "number" ||
    !Number.isSafeInteger(receipt.executedAt) ||
    Number(receipt.executedAt) <= 0 ||
    typeof receipt.stdout !== "string" ||
    typeof receipt.stderr !== "string" ||
    typeof receipt.truncated !== "boolean" ||
    typeof receipt.summary !== "string"
  ) {
    return null;
  }
  return {
    check,
    status: String(receipt.status) as WorkerCheckStatus,
    command: boundedStoredText(receipt.command, 500),
    transport: receipt.transport as "local" | "ssh",
    dependencySource: receipt.dependencySource as "worktree" | "source" | null,
    timeoutMs: Number(receipt.timeoutMs),
    exitCode: receipt.exitCode === null ? null : Number(receipt.exitCode),
    durationMs: Number(receipt.durationMs),
    executedAt: Number(receipt.executedAt),
    stdout: boundedStoredText(receipt.stdout),
    stderr: boundedStoredText(receipt.stderr),
    truncated: receipt.truncated,
    summary: boundedStoredText(receipt.summary, 500),
  };
}

function parseWorkerChecks(value: unknown): CodexWorkerChecks | null {
  if (value === null || value === undefined) return null;
  try {
    const parsed = JSON.parse(String(value)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const checks: CodexWorkerChecks = {};
    for (const check of WORKER_CHECK_NAMES) {
      const receipt = parseCheckReceipt(check, record[check]);
      if (receipt) checks[check] = receipt;
    }
    return Object.keys(checks).length > 0 ? checks : null;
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
    summaryReturn: parseSummaryReturn(row.summary_return_json),
    worktreeCleanup: parseWorktreeCleanup(row.worktree_cleanup_json),
    checks: parseWorkerChecks(row.worker_checks_json),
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
         SUM(CASE WHEN host_id = ? THEN 1 ELSE 0 END) AS host_count
       FROM delegation_runtime_runs
       WHERE user_id = ?
         AND state IN ('queued', 'dispatching', 'running', 'cancel_requested')`,
    ).get(
      String(delegation.target_host_id),
      input.userId,
    ) as {
      global_count: number | bigint;
      host_count: number | bigint;
    };
    // Writable Codex workers are isolated per execution. Host and global slots
    // bound concurrency; a Workspace-wide slot would reject the second isolated
    // worktree even though it cannot contend for the source checkout.
    if (
      Number(capacity.global_count) >= 4 ||
      Number(capacity.host_count) >= 2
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
  assertWorktreeCleanupMetadata(cleanup);
  const result = db.prepare(
    `UPDATE delegation_runtime_runs
     SET worktree_cleanup_json = ?
     WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
       AND state IN ('succeeded', 'failed', 'canceled', 'outcome_unknown')
       AND worktree_cleanup_json IS NULL`,
  ).run(
    worktreeCleanupJson(cleanup),
    userId,
    executionId,
    CODEX_WORKER_ADAPTER_VERSION,
  );
  if (Number(result.changes) !== 1) return null;
  return getCodexWorkerRun(userId, executionId);
}

/**
 * Claim one cleanup before touching Git. The SQL predicate is the single winner
 * for concurrent cleanup calls and refuses a draft/confirmed review that could
 * still be confirmed or exported as a candidate.
 */
export function claimCodexWorkerWorktreeCleanup(
  userId: string,
  executionId: string,
  claim: {
    claimId: string;
    cleanedAt: number;
    branch: string;
  },
): CodexWorkerRun | null {
  assertWorktreeCleanupMetadata({
    ...claim,
    removed: false,
    state: "pending",
  });
  return inImmediateTransaction(() => {
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET worktree_cleanup_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state IN ('succeeded', 'failed', 'canceled', 'outcome_unknown')
         AND worktree_cleanup_json IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM delegation_worker_reviews
           WHERE user_id = ? AND execution_id = ?
             AND state IN ('draft', 'confirmed')
         )`,
    ).run(
      worktreeCleanupJson({
        ...claim,
        removed: false,
        state: "pending",
      }),
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
      userId,
      executionId,
    );
    return Number(result.changes) === 1
      ? getCodexWorkerRun(userId, executionId)
      : null;
  });
}

/** Finish a cleanup claim with a bounded, path-free receipt. */
export function finishCodexWorkerWorktreeCleanup(
  userId: string,
  executionId: string,
  claimId: string,
  outcome: {
    state: "completed" | "failed";
    removed: boolean;
    errorCode?: string | null;
  },
): CodexWorkerRun | null {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claimId)) {
    throw new RangeError("invalid worktree cleanup claim");
  }
  return inImmediateTransaction(() => {
    const row = db.prepare(
      `SELECT worktree_cleanup_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?`,
    ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
      | { worktree_cleanup_json: unknown }
      | undefined;
    if (!row) return null;
    const pending = parseWorktreeCleanup(row.worktree_cleanup_json);
    if (
      !pending ||
      pending.state !== "pending" ||
      pending.claimId !== claimId
    ) {
      return null;
    }
    const cleanup: CodexWorkerWorktreeCleanup = {
      cleanedAt: pending.cleanedAt,
      branch: pending.branch,
      removed: outcome.removed,
      state: outcome.state,
      claimId,
      errorCode: outcome.errorCode ?? null,
    };
    assertWorktreeCleanupMetadata(cleanup);
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET worktree_cleanup_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND worktree_cleanup_json = ?`,
    ).run(
      worktreeCleanupJson(cleanup),
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
      String(row.worktree_cleanup_json),
    );
    return Number(result.changes) === 1
      ? getCodexWorkerRun(userId, executionId)
      : null;
  });
}

/**
 * Persist the newest receipt for one check without touching state, revision,
 * cleanup metadata, or run timestamps. Validation keeps a malformed caller from
 * growing the nullable JSON column without a bound.
 */
export function markCodexWorkerCheck(
  userId: string,
  executionId: string,
  receipt: CodexWorkerCheckReceipt,
): CodexWorkerRun | null {
  if (
    !WORKER_CHECK_NAMES.has(receipt.check) ||
    !WORKER_CHECK_STATUSES.has(receipt.status) ||
    !Number.isSafeInteger(receipt.timeoutMs) ||
    receipt.timeoutMs < 0 ||
    !Number.isSafeInteger(receipt.durationMs) ||
    receipt.durationMs < 0 ||
    !Number.isSafeInteger(receipt.executedAt) ||
    receipt.executedAt <= 0 ||
    (receipt.exitCode !== null &&
      (!Number.isSafeInteger(receipt.exitCode) || receipt.exitCode < 0)) ||
    (receipt.transport !== "local" && receipt.transport !== "ssh") ||
    (receipt.dependencySource !== null &&
      receipt.dependencySource !== "worktree" &&
      receipt.dependencySource !== "source")
  ) {
    throw new RangeError("invalid worker check receipt");
  }
  return inImmediateTransaction(() => {
    const row = db.prepare(
      `SELECT worker_checks_json FROM delegation_runtime_runs
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state IN ('succeeded', 'failed', 'canceled', 'outcome_unknown')`,
    ).get(userId, executionId, CODEX_WORKER_ADAPTER_VERSION) as
      | { worker_checks_json: unknown }
      | undefined;
    if (!row) return null;
    const current = parseWorkerChecks(row.worker_checks_json) ?? {};
    const next: CodexWorkerChecks = {
      ...current,
      [receipt.check]: {
        ...receipt,
        command: boundedStoredText(receipt.command, 500),
        stdout: boundedStoredText(receipt.stdout),
        stderr: boundedStoredText(receipt.stderr),
        summary: boundedStoredText(receipt.summary, 500),
      },
    };
    const payload = JSON.stringify(next);
    if (Buffer.byteLength(payload, "utf8") > 48 * 1024) {
      throw new RangeError("worker check receipt exceeds the persistence bound");
    }
    const result = db.prepare(
      `UPDATE delegation_runtime_runs
       SET worker_checks_json = ?
       WHERE user_id = ? AND execution_id = ? AND adapter_version = ?
         AND state IN ('succeeded', 'failed', 'canceled', 'outcome_unknown')`,
    ).run(
      payload,
      userId,
      executionId,
      CODEX_WORKER_ADAPTER_VERSION,
    );
    if (Number(result.changes) !== 1) return null;
    return getCodexWorkerRun(userId, executionId);
  });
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
