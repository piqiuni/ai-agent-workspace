import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  beginDelegationRunCleanup,
  completeDelegationRun,
  failDelegationRun,
  finishDelegationRunCleanup,
  getAgent,
  getDelegation,
  getDelegationRun,
  getHost,
  insertDelegationRun,
  markDelegationRunRunning,
  recoverAbandonedDelegationRuns,
  type DelegationRunRow,
  type HostRow,
} from "./db.js";
import { recoverDelegationRuntimeRuns } from "./delegationRuntimeStore.js";
import { env } from "./env.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifyScopedHostRealPath } from "./hostPathRealPath.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "./hostPathScope.js";
import type { DelegationDiffReceipt, DelegationExecution } from "./contracts.js";

const TOKEN_TTL_MS = 15 * 60_000;
const PATCH_LIMIT = 64 * 1024;

export class DelegationExecutionError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationExecutionError";
  }
}

function error(status: number, code: string, message: string): never {
  throw new DelegationExecutionError(status, code, message);
}

function runGit(cwd: string, args: string[], timeout = 20_000): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || "git failed").trim();
    error(409, "git_failed", detail.slice(-2_000));
  }
  return result.stdout.trim();
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function receiptOf(run: DelegationRunRow): DelegationDiffReceipt | null {
  if (run.status !== "completed_with_diff") return null;
  if (
    !run.baseBranch || !run.baseCommit || !run.branch || !run.worktreePath
    || run.diffPatch === null || run.diffStat === null
  ) return null;
  return {
    baseBranch: run.baseBranch,
    baseCommit: run.baseCommit,
    branch: run.branch,
    worktreePath: run.worktreePath,
    patch: run.diffPatch,
    patchTruncated: run.diffPatchTruncated,
    stat: run.diffStat,
    changedFiles: run.changedFiles,
    createdAt: run.endedAt ?? run.updatedAt,
  };
}

export function publicDelegationExecution(run: DelegationRunRow): DelegationExecution {
  return {
    delegationId: run.delegationId,
    executor: "fixture",
    status: run.status,
    permission: run.permission,
    operationTokenExpiresAt: run.operationTokenExpiresAt,
    receipt: receiptOf(run),
    errorCode: run.errorCode,
    error: run.error,
    cleanup: {
      status: run.cleanupStatus,
      requestedAt: run.cleanupRequestedAt,
      completedAt: run.cleanupCompletedAt,
      worktreeRemoved: run.cleanupWorktreeRemoved,
      branchRemoved: run.cleanupBranchRemoved,
      error: run.cleanupError,
    },
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

function samePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (process.platform === "win32") {
    return resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
  }
  return resolvedLeft === resolvedRight;
}

function gitTry(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: !result.error && result.status === 0,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? result.error?.message ?? "").trim(),
  };
}

function cleanupWorktreeRoot(): string {
  return path.join(env.dataDir, "delegation-worktrees");
}

/**
 * Cleanup may only touch the one directory this executor owns. Re-check the
 * stored path, its canonical target and the directory shape before any Git
 * command, so a corrupted row or swapped symlink cannot redirect removal.
 */
function verifiedCleanupWorktreePath(run: DelegationRunRow, delegationId: string): string {
  const root = cleanupWorktreeRoot();
  const candidate = run.worktreePath ?? path.join(root, delegationId);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (!isWithin(resolvedRoot, resolved) || samePath(resolvedRoot, resolved)) {
    error(409, "cleanup_path_unverified", "delegation cleanup path is outside the worktree root");
  }
  if (!fs.existsSync(resolved)) return resolved;

  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    error(409, "cleanup_path_unverified", "delegation cleanup path is a symbolic link");
  }
  const canonicalRoot = fs.realpathSync(root);
  const canonical = fs.realpathSync(resolved);
  if (!isWithin(canonicalRoot, canonical) || samePath(canonicalRoot, canonical)) {
    error(409, "cleanup_path_unverified", "delegation cleanup path resolves outside the worktree root");
  }
  return resolved;
}

function registeredWorktree(repoRoot: string, worktreePath: string): { path: string; branch: string | null } | null {
  const text = runGit(repoRoot, ["worktree", "list", "--porcelain"]);
  let current: { path: string; branch: string | null } | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current && samePath(current.path, worktreePath)) return current;
      current = { path: line.slice("worktree ".length), branch: null };
      continue;
    }
    if (line.startsWith("branch refs/heads/") && current) {
      current.branch = line.slice("branch refs/heads/".length);
    }
  }
  return current && samePath(current.path, worktreePath) ? current : null;
}

/**
 * Explicitly remove the isolated worktree and branch recorded by one terminal
 * execution. The source checkout is never checked out, reset, merged or
 * advanced; only the delegation branch may be deleted.
 */
export function cleanupDelegationExecution(
  userId: string,
  delegationId: string,
): DelegationExecution {
  const delegation = getDelegation(userId, delegationId);
  if (!delegation) error(404, "not_found", "delegation plan not found");
  const run = getDelegationRun(userId, delegationId);
  if (!run) error(404, "not_found", "delegation execution not found");
  if (run.status === "queued" || run.status === "running") {
    error(409, "execution_active", "queued or running executions cannot be cleaned up");
  }
  if (run.cleanupStatus !== "not_requested") return publicDelegationExecution(run);

  const worktreePath = verifiedCleanupWorktreePath(run, delegationId);
  const branchPrefix = `aiaw/delegation-${delegationId.slice(0, 8)}-`;
  if (run.branch && !run.branch.startsWith(branchPrefix)) {
    error(409, "cleanup_path_unverified", "execution branch is not owned by this delegation");
  }
  if (run.branch && run.baseBranch && run.branch === run.baseBranch) {
    error(409, "cleanup_path_unverified", "execution branch collides with the source checkout branch");
  }

  const worktreeExists = fs.existsSync(worktreePath);
  const requested = beginDelegationRunCleanup(userId, delegationId);
  if (!requested) error(409, "conflict", "delegation cleanup no longer owns its run record");

  if (!worktreeExists && !run.branch) {
    const finished = finishDelegationRunCleanup(userId, delegationId, {
      status: "cleaned",
      worktreeRemoved: false,
      branchRemoved: false,
      error: null,
    });
    if (!finished) error(409, "conflict", "delegation cleanup no longer owns its run record");
    return publicDelegationExecution(finished);
  }

  const repoRoot = path.resolve(delegation.targetWorkspaceRoot);
  let worktreeRemoved = false;
  let branchRemoved = false;
  let cleanupError: string | null = null;

  try {
    const topLevel = runGit(repoRoot, ["rev-parse", "--show-toplevel"]);
    if (!samePath(topLevel, repoRoot)) {
      error(409, "workspace_not_repo_root", "delegation source is no longer the Git repository root");
    }
    if (isWithin(repoRoot, worktreePath) || isWithin(worktreePath, repoRoot)) {
      error(409, "cleanup_path_unverified", "delegation cleanup path overlaps the source checkout");
    }

    let branch = run.branch;
    const entry = registeredWorktree(repoRoot, worktreePath);
    if (entry?.branch && !branch) branch = entry.branch;
    if (branch && !branch.startsWith(branchPrefix)) {
      error(409, "cleanup_path_unverified", "registered worktree branch is not owned by this delegation");
    }

    if (worktreeExists) {
      if (!entry) {
        error(409, "cleanup_worktree_unregistered", "worktree path exists but is not registered with the source repository");
      }
      runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], 60_000);
      worktreeRemoved = true;
    } else if (entry) {
      runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], 60_000);
      worktreeRemoved = true;
    }

    if (branch) {
      const head = gitTry(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (head.ok && head.stdout === branch) {
        error(409, "cleanup_branch_checked_out", "delegation branch is the source checkout HEAD");
      }
      const exists = gitTry(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (exists.ok) {
        runGit(repoRoot, ["branch", "-D", branch]);
        branchRemoved = true;
      }
    }
  } catch (cause) {
    cleanupError = cause instanceof Error ? cause.message : String(cause);
  }

  const status = cleanupError
    ? (worktreeRemoved || branchRemoved ? "partial" : "failed")
    : "cleaned";
  const finished = finishDelegationRunCleanup(userId, delegationId, {
    status,
    worktreeRemoved,
    branchRemoved,
    error: cleanupError,
  });
  if (!finished) error(409, "conflict", "delegation cleanup no longer owns its run record");
  return publicDelegationExecution(finished);
}

recoverAbandonedDelegationRuns();
recoverDelegationRuntimeRuns();

/**
 * Execute a planned delegation in a local Git worktree with a deterministic,
 * model-free fixture provider.
 *
 * Re-runs every authority check against current Hub state. Permission decides
 * whether a write is allowed; the short-lived operation token is only an
 * identity for this execution, never path authority or a sandbox.
 */
export async function executeFixtureDelegation(
  userId: string,
  delegationId: string,
): Promise<{ execution: DelegationExecution; operationToken: string }> {
  const delegation = getDelegation(userId, delegationId);
  if (!delegation) error(404, "not_found", "delegation plan not found");
  if (delegation.status !== "planned") {
    error(409, "conflict", `delegation plan is ${delegation.status}`);
  }
  if (delegation.permission === "readonly") {
    error(403, "permission_denied", "readonly delegation cannot create a branch or worktree");
  }
  if (delegation.expiresAt <= Date.now()) {
    error(409, "conflict", "delegation plan has expired");
  }
  if (getDelegationRun(userId, delegationId)) {
    error(409, "execution_exists", "this delegation already has an execution record; it was not replayed");
  }

  const sourceAgent = getAgent(delegation.sourceAgentId);
  if (!sourceAgent || sourceAgent.userId !== userId) {
    error(404, "not_found", "source agent is no longer available");
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) error(404, "not_found", "target Host was not found");
  if (isHostDisabled(host.config)) error(409, "conflict", "target Host is disabled");
  if (host.config.kind !== "local") {
    error(409, "platform_unsupported", "fixture delegation executor currently supports only local Hosts");
  }

  let scope;
  try {
    scope = verifiedWorkspaceScope(userId, host, delegation.targetWorkspaceId);
  } catch (cause) {
    if (cause instanceof WorkspaceScopeError) error(cause.status, cause.code, cause.message);
    throw cause;
  }
  if (scope.root !== delegation.targetWorkspaceRoot) {
    error(409, "path_unverified", "verified Workspace root changed since the delegation was planned");
  }

  let repoRoot: string;
  try {
    repoRoot = await verifyScopedHostRealPath(host.config, scope, scope.root);
  } catch (cause) {
    if (cause instanceof WorkspaceScopeError) error(cause.status, cause.code, cause.message);
    throw cause;
  }
  const topLevel = runGit(repoRoot, ["rev-parse", "--show-toplevel"]);
  if (path.resolve(topLevel) !== path.resolve(repoRoot)) {
    error(409, "workspace_not_repo_root", "verified Workspace must be the Git repository root");
  }

  const operationToken = crypto.randomBytes(32).toString("hex");
  const operationTokenHash = crypto.createHash("sha256").update(operationToken).digest("hex");
  const operationTokenExpiresAt = Math.min(Date.now() + TOKEN_TTL_MS, delegation.expiresAt);
  const run = insertDelegationRun({
    delegationId,
    userId,
    permission: delegation.permission,
    operationTokenHash,
    operationTokenExpiresAt,
  });
  if (!run) {
    error(409, "execution_exists", "this delegation already has an execution record; it was not replayed");
  }

  markDelegationRunRunning(userId, delegationId);
  try {
    const baseBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const baseCommit = runGit(repoRoot, ["rev-parse", "HEAD"]);
    const branch = `aiaw/delegation-${delegationId.slice(0, 8)}-${operationToken.slice(0, 8)}`;
    const worktreePath = path.join(env.dataDir, "delegation-worktrees", delegationId);

    if (isWithin(repoRoot, worktreePath)) {
      error(409, "conflict", "delegation worktree would be created inside the source repository");
    }
    if (fs.existsSync(worktreePath)) {
      error(409, "conflict", "delegation worktree path already exists");
    }
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true, mode: 0o700 });
    runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseCommit], 60_000);

    const marker = path.join(
      worktreePath,
      ".ai-agent-workspace",
      `delegation-${delegationId.slice(0, 8)}.md`,
    );
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(
      marker,
      [
        `# Delegation fixture ${delegationId}`,
        "",
        `Source agent: ${delegation.sourceAgentName}`,
        `Permission: ${delegation.permission}`,
        `Acceptance profiles: ${delegation.acceptanceProfileIds.join(", ") || "none"}`,
        `Acceptance commands: ${delegation.acceptanceCommands.length}`,
        "Acceptance execution: blocked (recorded, not run)",
        "",
        "Deterministic fixture executor. No model request was made.",
        "",
      ].join("\n"),
      { mode: 0o600 },
    );

    runGit(worktreePath, ["add", "-A"], 60_000);
    const patch = runGit(
      worktreePath,
      ["-c", "core.quotepath=false", "diff", "--cached", "--binary", "--no-color", "--no-ext-diff"],
      60_000,
    );
    if (!patch) error(409, "receipt_empty", "fixture executor produced no diff");
    const stat = runGit(
      worktreePath,
      ["-c", "core.quotepath=false", "diff", "--cached", "--stat", "--no-color"],
      60_000,
    );
    const changedFiles = runGit(
      worktreePath,
      ["-c", "core.quotepath=false", "diff", "--cached", "--name-status", "--no-color"],
      60_000,
    ).split(/\r?\n/).filter(Boolean);

    const truncated = patch.length > PATCH_LIMIT;
    const completed = completeDelegationRun(userId, delegationId, {
      baseBranch,
      baseCommit,
      branch,
      worktreePath,
      patch: truncated ? patch.slice(0, PATCH_LIMIT) : patch,
      patchTruncated: truncated,
      stat,
      changedFiles,
    });
    if (!completed) error(409, "conflict", "delegation execution no longer owns its run record");
    return { execution: publicDelegationExecution(completed), operationToken };
  } catch (cause) {
    const detail = cause instanceof DelegationExecutionError
      ? cause.message
      : (cause as Error).message;
    const code = cause instanceof DelegationExecutionError ? cause.code : "executor_failed";
    failDelegationRun(userId, delegationId, code, detail.slice(-2_000));
    if (cause instanceof DelegationExecutionError) throw cause;
    throw new DelegationExecutionError(409, code, detail);
  }
}
