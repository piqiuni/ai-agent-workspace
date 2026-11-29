import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import type {
  DelegationCleanupState,
  DelegationDiffReceipt,
  DelegationExecutionState,
  DelegationPermission,
} from "./contracts.js";
import { getDelegation, getDelegationRun, getHost, type DelegationRunRow } from "./db.js";
import { env } from "./env.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifyScopedHostRealPath } from "./hostPathRealPath.js";
import {
  verifiedWorkspaceScope,
  WorkspaceScopeError,
  type VerifiedWorkspaceScope,
} from "./hostPathScope.js";

/**
 * Read-only merge/apply preflight.
 *
 * This is a review contract, not an authorization. It describes whether a
 * human could safely inspect and merge the recorded execution branch later.
 * No Gateway route performs the merge, checks out the branch, or runs an
 * acceptance profile.
 */
export const DELEGATION_APPLY_STATES = [
  "ready_for_human_confirmation",
  "blocked",
  "outcome_unknown",
] as const;
export type DelegationApplyState = (typeof DELEGATION_APPLY_STATES)[number];

export const DELEGATION_APPLY_CHECK_STATES = ["pass", "fail", "unknown"] as const;
export type DelegationApplyCheckState = (typeof DELEGATION_APPLY_CHECK_STATES)[number];

export interface DelegationApplyCheck {
  /** Stable check ID; failed and unknown IDs also appear in `blockers`. */
  id: string;
  state: DelegationApplyCheckState;
  detail: string | null;
}

export interface DelegationApplySource {
  repositoryRoot: string;
  /** Current source checkout branch; null when the read failed. */
  branch: string | null;
  /** Current source checkout HEAD; null when the read failed. */
  commit: string | null;
  /** null means Git could not report a definitive working-tree state. */
  clean: boolean | null;
}

export interface DelegationApplyExecutionSummary {
  status: DelegationExecutionState;
  permission: DelegationPermission;
  branch: string | null;
  baseBranch: string | null;
  baseCommit: string | null;
  worktreePath: string | null;
  cleanupStatus: DelegationCleanupState;
}

export interface DelegationApplyPreflight {
  delegationId: string;
  revision: "delegation-apply-preflight-v1";
  applyMode: "manual_confirmation_only";
  /** Literal: no Gateway endpoint currently performs merge or apply. */
  executionAuthority: "none";
  requiresHumanConfirmation: true;
  /**
   * `outcome_unknown` takes precedence when any observation is indeterminate;
   * `blocked` means at least one definite precondition failed.
   */
  state: DelegationApplyState;
  /** Unique check IDs whose state is `fail` or `unknown`. */
  blockers: string[];
  checks: DelegationApplyCheck[];
  source: DelegationApplySource | null;
  execution: DelegationApplyExecutionSummary | null;
  /** Recomputed on every read; no preflight state is persisted. */
  evaluatedAt: number;
}

export class DelegationApplyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationApplyError";
  }
}

interface GitRead {
  ok: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
}

function gitRead(cwd: string, args: string[]): GitRead {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? result.error?.message ?? "").trim(),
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

function executionSummary(run: DelegationRunRow): DelegationApplyExecutionSummary {
  return {
    status: run.status,
    permission: run.permission,
    branch: run.branch,
    baseBranch: run.baseBranch,
    baseCommit: run.baseCommit,
    worktreePath: run.worktreePath,
    cleanupStatus: run.cleanupStatus,
  };
}

function worktreeRoot(): string {
  return path.join(env.dataDir, "delegation-worktrees");
}

/**
 * Re-check the stored worktree path without writing anything. The same
 * containment rules used by cleanup apply here so a corrupted row or symlink
 * cannot make a merge preview point outside the executor's directory.
 */
function inspectWorktreePath(
  run: DelegationRunRow,
  delegationId: string,
): { state: DelegationApplyCheckState; detail: string | null; path: string | null } {
  const root = worktreeRoot();
  const candidate = run.worktreePath ?? path.join(root, delegationId);
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (!isWithin(resolvedRoot, resolved) || samePath(resolvedRoot, resolved)) {
    return {
      state: "fail",
      detail: "stored worktree path is outside the delegation worktree root",
      path: null,
    };
  }
  if (!fs.existsSync(resolved)) {
    return { state: "fail", detail: "execution worktree no longer exists", path: null };
  }

  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (cause) {
    return {
      state: "unknown",
      detail: cause instanceof Error ? cause.message : String(cause),
      path: null,
    };
  }
  if (stat.isSymbolicLink()) {
    return { state: "fail", detail: "execution worktree path is a symbolic link", path: null };
  }

  try {
    const canonicalRoot = fs.realpathSync(root);
    const canonical = fs.realpathSync(resolved);
    if (!isWithin(canonicalRoot, canonical) || samePath(canonicalRoot, canonical)) {
      return {
        state: "fail",
        detail: "execution worktree resolves outside the delegation worktree root",
        path: null,
      };
    }
    return { state: "pass", detail: null, path: resolved };
  } catch (cause) {
    return {
      state: "unknown",
      detail: cause instanceof Error ? cause.message : String(cause),
      path: null,
    };
  }
}

function registeredWorktree(
  repoRoot: string,
  worktreePath: string,
): { state: DelegationApplyCheckState; detail: string | null; branch: string | null } {
  const list = gitRead(repoRoot, ["worktree", "list", "--porcelain"]);
  if (!list.ok) {
    return {
      state: "unknown",
      detail: list.stderr || "git worktree list failed",
      branch: null,
    };
  }

  let current: { path: string; branch: string | null } | null = null;
  for (const line of list.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current && samePath(current.path, worktreePath)) {
        return { state: "pass", detail: null, branch: current.branch };
      }
      current = { path: line.slice("worktree ".length), branch: null };
      continue;
    }
    if (line.startsWith("branch refs/heads/") && current) {
      current.branch = line.slice("branch refs/heads/".length);
    }
  }
  if (current && samePath(current.path, worktreePath)) {
    return { state: "pass", detail: null, branch: current.branch };
  }
  return {
    state: "fail",
    detail: "execution worktree is not registered with the source repository",
    branch: null,
  };
}

/**
 * Read-only merge/apply preflight for one terminal delegation execution.
 *
 * The result is descriptive only: it never merges, applies, checks out,
 * resets, pushes, cleans up, or executes acceptance profiles. Repeating the
 * call recomputes the same observations without persisting a decision.
 */
export async function preflightDelegationApply(
  userId: string,
  delegationId: string,
): Promise<DelegationApplyPreflight> {
  const delegation = getDelegation(userId, delegationId);
  if (!delegation) {
    throw new DelegationApplyError(404, "not_found", "delegation plan not found");
  }

  const run = getDelegationRun(userId, delegationId);
  const checks: DelegationApplyCheck[] = [];
  const add = (
    id: string,
    state: DelegationApplyCheckState,
    detail: string | null = null,
  ): void => {
    checks.push({ id, state, detail });
  };

  add(
    "permission_writable",
    delegation.permission === "readonly" ? "fail" : "pass",
    delegation.permission === "readonly"
      ? "readonly delegation cannot create or merge a branch"
      : null,
  );

  const host = getHost(userId, delegation.targetHostId);
  if (!host) {
    add("host_available", "fail", "target Host was not found");
  } else if (isHostDisabled(host.config)) {
    add("host_available", "fail", "target Host is disabled");
  } else {
    add("host_available", "pass");
  }

  let scope: VerifiedWorkspaceScope | null = null;
  if (host && !isHostDisabled(host.config)) {
    add(
      "host_local",
      host.config.kind === "local" ? "pass" : "fail",
      host.config.kind === "local"
        ? null
        : `fixture execution requires a local Host; ${host.config.kind} is not supported`,
    );
    try {
      scope = verifiedWorkspaceScope(userId, host, delegation.targetWorkspaceId);
      add("workspace_verified", "pass");
      add(
        "workspace_root_stable",
        samePath(scope.root, delegation.targetWorkspaceRoot) ? "pass" : "fail",
        samePath(scope.root, delegation.targetWorkspaceRoot)
          ? null
          : "verified Workspace root changed since the delegation was planned",
      );
    } catch (cause) {
      if (!(cause instanceof WorkspaceScopeError)) throw cause;
      add("workspace_verified", "fail", `${cause.code}: ${cause.message}`);
    }
  }

  let repoRoot: string | null = null;
  if (host && scope && host.config.kind === "local" && !isHostDisabled(host.config)) {
    try {
      const resolved = await verifyScopedHostRealPath(host.config, scope, scope.root);
      if (!samePath(resolved, scope.root)) {
        add("repository_root", "fail", "verified Workspace root resolves to a different path");
      } else {
        const topLevel = gitRead(resolved, ["rev-parse", "--show-toplevel"]);
        if (!topLevel.ok) {
          add("repository_root", "unknown", topLevel.stderr || "git rev-parse failed");
        } else if (!samePath(topLevel.stdout, resolved)) {
          add("repository_root", "fail", "verified Workspace is not the Git repository root");
        } else {
          add("repository_root", "pass");
          repoRoot = resolved;
        }
      }
    } catch (cause) {
      if (!(cause instanceof WorkspaceScopeError)) throw cause;
      add("repository_root", "fail", `${cause.code}: ${cause.message}`);
    }
  }

  if (!run) {
    add("execution_exists", "fail", "this delegation has no execution record");
  } else {
    add("execution_exists", "pass");
    if (run.status === "queued" || run.status === "running") {
      add("execution_status", "unknown", `execution is ${run.status}; no terminal receipt exists`);
    } else if (run.status === "completed_with_diff") {
      add("execution_status", "pass");
    } else if (run.errorCode === "operation_outcome_unknown") {
      add("execution_status", "unknown", "execution outcome is unknown and must not be replayed");
    } else {
      add("execution_status", "fail", `execution is ${run.status}; no diff can be reviewed`);
    }
    if (run.error) {
      add("execution_error", "fail", `${run.errorCode ?? "executor_failed"}: ${run.error}`);
    }
    if (run.cleanupStatus !== "not_requested") {
      add("cleanup_not_started", "fail", `cleanup was recorded as ${run.cleanupStatus}`);
    } else {
      add("cleanup_not_started", "pass");
    }
  }

  const receipt = run ? receiptOf(run) : null;
  if (run) {
    add(
      "receipt_present",
      receipt ? "pass" : (run.status === "queued" || run.status === "running" ? "unknown" : "fail"),
      receipt ? null : "no completed diff receipt is available",
    );
  }

  let source: DelegationApplySource | null = null;
  if (repoRoot) {
    const currentBranch = gitRead(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const currentCommit = gitRead(repoRoot, ["rev-parse", "HEAD"]);
    const status = gitRead(repoRoot, ["status", "--porcelain"]);
    const clean = status.ok ? status.stdout.length === 0 : null;
    source = {
      repositoryRoot: repoRoot,
      branch: currentBranch.ok ? currentBranch.stdout : null,
      commit: currentCommit.ok ? currentCommit.stdout : null,
      clean,
    };

    if (!currentBranch.ok) {
      add("source_branch", "unknown", currentBranch.stderr || "git rev-parse --abbrev-ref failed");
    } else if (receipt) {
      add(
        "source_branch",
        currentBranch.stdout === receipt.baseBranch ? "pass" : "fail",
        currentBranch.stdout === receipt.baseBranch
          ? null
          : `source checkout is on ${currentBranch.stdout}, receipt base is ${receipt.baseBranch}`,
      );
    }

    if (!currentCommit.ok) {
      add("source_commit", "unknown", currentCommit.stderr || "git rev-parse HEAD failed");
    } else if (receipt) {
      add(
        "source_commit",
        currentCommit.stdout === receipt.baseCommit ? "pass" : "fail",
        currentCommit.stdout === receipt.baseCommit
          ? null
          : "source checkout HEAD advanced since the execution receipt",
      );
    }

    add(
      "source_checkout_clean",
      clean === null ? "unknown" : clean ? "pass" : "fail",
      clean === null
        ? status.stderr || "git status failed"
        : clean ? null : "source checkout has uncommitted changes",
    );
  }

  if (repoRoot && receipt) {
    const branchPrefix = `aiaw/delegation-${delegationId.slice(0, 8)}-`;
    add(
      "execution_branch",
      receipt.branch.startsWith(branchPrefix) && receipt.branch !== receipt.baseBranch
        ? "pass"
        : "fail",
      receipt.branch.startsWith(branchPrefix) && receipt.branch !== receipt.baseBranch
        ? null
        : "receipt branch is not owned by this delegation or collides with the source branch",
    );

    const branchRef = gitRead(repoRoot, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${receipt.branch}`,
    ]);
    add(
      "branch_exists",
      branchRef.status === 0 ? "pass" : branchRef.status === 1 ? "fail" : "unknown",
      branchRef.status === 0
        ? null
        : branchRef.status === 1
          ? "execution branch no longer exists"
          : branchRef.stderr || "git show-ref failed",
    );

    const worktree = inspectWorktreePath(run!, delegationId);
    add("worktree_path", worktree.state, worktree.detail);

    if (worktree.state === "pass" && worktree.path) {
      const registered = registeredWorktree(repoRoot, worktree.path);
      add(
        "worktree_registered",
        registered.state === "pass" && registered.branch !== receipt.branch ? "fail" : registered.state,
        registered.state === "pass" && registered.branch !== receipt.branch
          ? `registered worktree branch is ${registered.branch ?? "detached"}, receipt is ${receipt.branch}`
          : registered.detail,
      );

      if (branchRef.status === 0) {
        const branchCommit = gitRead(repoRoot, ["rev-parse", `refs/heads/${receipt.branch}`]);
        const worktreeHead = gitRead(worktree.path, ["rev-parse", "HEAD"]);
        if (!branchCommit.ok || !worktreeHead.ok) {
          add(
            "worktree_head",
            "unknown",
            branchCommit.stderr || worktreeHead.stderr || "could not read branch and worktree HEAD",
          );
        } else {
          add(
            "worktree_head",
            branchCommit.stdout === worktreeHead.stdout ? "pass" : "fail",
            branchCommit.stdout === worktreeHead.stdout
              ? null
              : "worktree HEAD does not match the execution branch tip",
          );
        }
      }

      const ancestry = gitRead(repoRoot, [
        "merge-base",
        "--is-ancestor",
        receipt.baseCommit,
        `refs/heads/${receipt.branch}`,
      ]);
      add(
        "branch_ancestry",
        ancestry.status === 0 ? "pass" : ancestry.status === 1 ? "fail" : "unknown",
        ancestry.status === 0
          ? null
          : ancestry.status === 1
            ? "execution branch no longer descends from the receipt base commit"
            : ancestry.stderr || "git merge-base failed",
      );
    }
  }

  const blockers = checks.filter((check) => check.state !== "pass").map((check) => check.id);
  const state: DelegationApplyState = checks.some((check) => check.state === "unknown")
    ? "outcome_unknown"
    : blockers.length > 0
      ? "blocked"
      : "ready_for_human_confirmation";

  return {
    delegationId,
    revision: "delegation-apply-preflight-v1",
    applyMode: "manual_confirmation_only",
    executionAuthority: "none",
    requiresHumanConfirmation: true,
    state,
    blockers,
    checks,
    source,
    execution: run ? executionSummary(run) : null,
    evaluatedAt: Date.now(),
  };
}
