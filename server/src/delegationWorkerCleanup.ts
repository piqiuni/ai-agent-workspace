import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  getDelegation,
  getHost,
  getWorkspace,
  hasActiveDelegationWorkerReview,
  type HostRow,
} from "./db.js";
import { env } from "./env.js";
import { isTerminalRuntimeState } from "./delegationRuntime.js";
import {
  claimCodexWorkerWorktreeCleanup,
  finishCodexWorkerWorktreeCleanup,
  getCodexWorkerRun,
} from "./delegationWorkerStore.js";
import {
  remoteWorktreeOverlapsRepo,
  remoteWorkerWorktreePath,
  removeRemoteWorkerWorktree,
  removeWorkerWorktree,
  type WorkerWorktreeRuntime,
} from "./delegationWorktree.js";
import { runRemoteAsync } from "./rpc/host-connection.js";
import { sameHostPath, verifyScopedHostRealPath } from "./hostPathRealPath.js";
import {
  verifiedWorkspaceScope,
  type VerifiedWorkspaceScope,
} from "./hostPathScope.js";

const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER_BRANCH_PREFIX = "aiaw/worker-";
const REMOTE_GIT_TIMEOUT_MS = 20_000;

export class DelegationWorkerCleanupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerCleanupError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerCleanupError(status, code, message);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative.length > 0 &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

function worktreeRoot(): string {
  return path.resolve(env.dataDir, "delegation-worktrees");
}

/**
 * Derive the only cleanup target this endpoint may touch. The browser supplies
 * no path; the execution id is validated before it becomes a directory name.
 */
function worktreePathForExecution(executionId: string): string {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(409, "worktree_path_invalid", "worker execution id is not usable as a worktree path");
  }
  const root = worktreeRoot();
  const target = path.resolve(root, `worker-${executionId}`);
  if (!isWithin(root, target)) {
    fail(409, "worktree_path_conflict", "worker worktree path escapes the delegated worktree root");
  }
  return target;
}

function assertRealPathWithin(root: string, target: string): void {
  try {
    const realRoot = fs.realpathSync(root);
    const realTarget = fs.realpathSync(target);
    if (!isWithin(realRoot, realTarget)) {
      fail(409, "worktree_path_conflict", "worker worktree resolves outside the delegated worktree root");
    }
  } catch (error) {
    if (error instanceof DelegationWorkerCleanupError) throw error;
    fail(409, "worktree_path_unverified", "worker worktree path cannot be resolved safely");
  }
}

async function verifyRemoteRepoRoot(
  host: HostRow,
  repoRoot: string,
  runtime: WorkerWorktreeRuntime,
): Promise<void> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(
    host.config,
    ["git", "-C", repoRoot, "rev-parse", "--show-toplevel"],
    REMOTE_GIT_TIMEOUT_MS,
    10,
  );
  if (!result.ok) {
    fail(
      502,
      "host_offline",
      String(
        result.timedOut
          ? "remote repository check timed out"
          : result.stderr || "remote repository check failed",
      ).slice(0, 500),
    );
  }
  const topLevel = String(result.stdout ?? "").trim();
  if (!topLevel || path.posix.resolve(topLevel) !== path.posix.resolve(repoRoot)) {
    fail(
      409,
      "workspace_not_repo_root",
      "verified Workspace must be the Git repository root",
    );
  }
}

function cleanupLocalWorktree(repoRoot: string, executionId: string, branch: string): boolean {
  const worktreePath = worktreePathForExecution(executionId);
  if (isWithin(repoRoot, worktreePath) || isWithin(worktreePath, repoRoot)) {
    fail(409, "worktree_path_conflict", "worker worktree path overlaps the source checkout");
  }

  const existed = fs.existsSync(worktreePath);
  if (existed) assertRealPathWithin(worktreeRoot(), worktreePath);

  removeWorkerWorktree({ repoRoot, worktreePath, branch });

  if (existed && fs.existsSync(worktreePath)) {
    fail(502, "worktree_remove_failed", "the worker worktree still exists after cleanup");
  }
  return existed && !fs.existsSync(worktreePath);
}

async function cleanupRemoteWorktree(
  host: HostRow,
  repoRoot: string,
  scope: VerifiedWorkspaceScope,
  executionId: string,
  branch: string,
  runtime: WorkerWorktreeRuntime,
): Promise<boolean> {
  await verifyRemoteRepoRoot(host, repoRoot, runtime);
  const worktreePath = remoteWorkerWorktreePath({
    executionId,
    homePath: scope.semantics.homePath,
  });
  if (remoteWorktreeOverlapsRepo(repoRoot, worktreePath)) {
    fail(409, "worktree_path_conflict", "worker worktree path overlaps the source checkout");
  }
  const removal = await removeRemoteWorkerWorktree(
    {
      config: host.config,
      repoRoot,
      worktreePath,
      branch,
    },
    runtime,
  );
  return removal.worktreeRemoved;
}

export interface WorkerWorktreeCleanupResult {
  ok: true;
  cleanedAt: number;
  branch: string;
  removed: boolean;
  state: "completed";
}

/**
 * Explicitly remove one terminal Codex Worker worktree and its branch.
 * The delegation, Host, Workspace, and verified root are re-read on every call;
 * no path is accepted from the request.
 */
export async function cleanupCodexWorkerWorktree(
  userId: string,
  delegationId: string,
  executionId: string,
  runtime: WorkerWorktreeRuntime = {},
): Promise<WorkerWorktreeCleanupResult> {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(409, "worktree_path_invalid", "worker execution id is not usable as a worktree path");
  }
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  if (!isTerminalRuntimeState(run.state)) {
    fail(409, "worker_not_terminal", "only a terminal worker can clean up its worktree");
  }
  if (run.worktreeCleanup) {
    fail(409, "already_cleaned", "worker worktree cleanup was already recorded");
  }

  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  const worktree =
    worker && typeof worker === "object"
      ? (worker as Record<string, unknown>).worktree as Record<string, unknown> | undefined
      : undefined;
  const branch =
    worktree && typeof worktree.branch === "string" ? worktree.branch.trim() : "";
  if (!branch) {
    fail(409, "worktree_not_found", "this worker has no isolated worktree to clean up");
  }
  if (
    branch.length > 256 ||
    !branch.startsWith(WORKER_BRANCH_PREFIX) ||
    /\s|[\u0000-\u001f]/u.test(branch)
  ) {
    fail(409, "worktree_branch_unverified", "worker worktree branch is not owned by this adapter");
  }

  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(409, "host_missing", "target Host is missing");
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    fail(
      409,
      "platform_unsupported",
      "Worker worktree cleanup supports local and SSH Hosts only",
    );
  }
  const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
  if (!workspace || workspace.hostId !== host.id) {
    fail(409, "workspace_identity_changed", "target Workspace is missing or moved");
  }
  const scope = verifiedWorkspaceScope(userId, host, workspace.id);
  if (!scope.root) fail(409, "path_unverified", "target Workspace has no verified root");
  try {
    if (!sameHostPath(scope.root, delegation.targetWorkspaceRoot, scope.semantics)) {
      fail(409, "workspace_root_changed", "Workspace root no longer matches the delegation's verified root");
    }
  } catch {
    fail(409, "path_unverified", "Workspace root cannot be compared with the delegation root");
  }
  if (workspace.branch && branch === workspace.branch) {
    fail(409, "worktree_branch_unverified", "worker branch collides with the source checkout branch");
  }

  const repoRoot = await verifyScopedHostRealPath(host.config, scope, scope.root, runtime);
  const claimId = randomUUID();
  const claimedAt = Date.now();
  const claimed = claimCodexWorkerWorktreeCleanup(userId, executionId, {
    claimId,
    cleanedAt: claimedAt,
    branch,
  });
  if (!claimed) {
    if (hasActiveDelegationWorkerReview(userId, delegationId, executionId)) {
      fail(
        409,
        "review_active",
        "finish or abandon the active Worker review before cleaning its worktree",
      );
    }
    fail(409, "already_cleaned", "another cleanup already claimed this worker worktree");
  }

  let removed: boolean;
  try {
    removed =
      host.config.kind === "ssh"
        ? await cleanupRemoteWorktree(host, repoRoot, scope, executionId, branch, runtime)
        : cleanupLocalWorktree(repoRoot, executionId, branch);
  } catch (cause) {
    const errorCode =
      cause instanceof DelegationWorkerCleanupError
        ? cause.code
        : "cleanup_failed";
    try {
      finishCodexWorkerWorktreeCleanup(userId, executionId, claimId, {
        state: "failed",
        removed: false,
        errorCode,
      });
    } catch {
      /* the original cleanup failure remains the caller-visible result */
    }
    throw cause;
  }

  const updated = finishCodexWorkerWorktreeCleanup(userId, executionId, claimId, {
    state: "completed",
    removed,
    errorCode: null,
  });
  if (!updated) {
    fail(409, "already_cleaned", "worker cleanup claim changed before completion");
  }
  return { ok: true, cleanedAt: claimedAt, branch, removed, state: "completed" };
}
