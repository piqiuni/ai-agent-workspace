import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HostConfig, HostRow } from "../../db.js";
import {
  remoteWorkerWorktreePath,
  remoteWorktreeOverlapsRepo,
} from "../../delegationWorktree.js";
import { env } from "../../env.js";
import type { VerifiedWorkspaceScope } from "../../hostPathScope.js";
import { runRemoteAsync, type RemoteAsyncResult } from "../../rpc/host-connection.js";
import {
  LOCAL_GIT_TIMEOUT_MS,
  REMOTE_GIT_TIMEOUT_MS,
  WORKER_BRANCH_PREFIX,
  fail,
  type WorkerCheckRuntime,
} from "./types.js";

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relative.length > 0 &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative)
  );
}

function isPosixWithin(parent: string, child: string): boolean {
  const relative = path.posix.relative(
    path.posix.resolve(parent),
    path.posix.resolve(child),
  );
  return (
    relative.length > 0 &&
    !relative.startsWith("../") &&
    relative !== ".." &&
    !path.posix.isAbsolute(relative)
  );
}

function sameLocalPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
}

function localWorktreeRoot(): string {
  return path.resolve(env.dataDir, "delegation-worktrees");
}

function localWorktreePath(executionId: string): string {
  const root = localWorktreeRoot();
  const target = path.resolve(root, `worker-${executionId}`);
  if (!isWithin(root, target)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path escapes the delegated worktree root",
    );
  }
  return target;
}

function localGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: LOCAL_GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const message = String(
      result.stderr ?? result.error?.message ?? "local repository check failed",
    ).trim();
    fail(
      502,
      "git_failed",
      `git ${args[0] ?? "command"} failed: ${message.slice(0, 500)}`,
    );
  }
  return String(result.stdout ?? "").trim();
}

export function assertWorkerBranch(branch: string, workspaceBranch: string | null): void {
  if (
    branch.length > 256 ||
    !branch.startsWith(WORKER_BRANCH_PREFIX) ||
    /[\s\u0000-\u001f]/u.test(branch)
  ) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker worktree branch is not owned by this adapter",
    );
  }
  if (workspaceBranch && branch === workspaceBranch) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker branch collides with the source checkout branch",
    );
  }
}

export function verifyLocalWorktree(input: {
  executionId: string;
  repoRoot: string;
  branch: string;
}): string {
  const worktreePath = localWorktreePath(input.executionId);
  if (
    isWithin(input.repoRoot, worktreePath) ||
    isWithin(worktreePath, input.repoRoot)
  ) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path overlaps the source checkout",
    );
  }
  if (!fs.existsSync(worktreePath)) {
    fail(409, "worktree_not_found", "worker worktree does not exist");
  }

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(localWorktreeRoot());
    realTarget = fs.realpathSync(worktreePath);
  } catch {
    fail(409, "worktree_path_unverified", "worker worktree path cannot be resolved");
  }
  if (!isWithin(realRoot, realTarget)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree resolves outside the delegated worktree root",
    );
  }
  let realRepoRoot: string;
  try {
    realRepoRoot = fs.realpathSync(input.repoRoot);
  } catch {
    fail(409, "path_unverified", "source repository root cannot be resolved");
  }
  if (isWithin(realRepoRoot, realTarget) || isWithin(realTarget, realRepoRoot)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree resolves onto the source checkout",
    );
  }

  const topLevel = localGit(realTarget, ["rev-parse", "--show-toplevel"]);
  if (!sameLocalPath(topLevel, realTarget)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree is not the verified Git repository root",
    );
  }
  const branch = localGit(realTarget, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== input.branch) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker worktree branch no longer matches the recorded branch",
    );
  }
  return realTarget;
}

async function remoteGit(
  config: HostConfig,
  cwd: string,
  args: string[],
  runtime: WorkerCheckRuntime,
): Promise<RemoteAsyncResult> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  return run(config, ["git", "-C", cwd, ...args], REMOTE_GIT_TIMEOUT_MS, 10);
}

export async function verifyRemoteWorktree(input: {
  host: HostRow;
  repoRoot: string;
  scope: VerifiedWorkspaceScope;
  executionId: string;
  branch: string;
  runtime: WorkerCheckRuntime;
}): Promise<string> {
  const worktreePath = remoteWorkerWorktreePath({
    executionId: input.executionId,
    homePath: input.scope.semantics.homePath,
  });
  const worktreeRoot = path.posix.dirname(worktreePath);
  if (!isPosixWithin(worktreeRoot, worktreePath)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path escapes the delegated worktree root",
    );
  }
  if (remoteWorktreeOverlapsRepo(input.repoRoot, worktreePath)) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree path overlaps the source checkout",
    );
  }

  const topLevel = await remoteGit(
    input.host.config,
    worktreePath,
    ["rev-parse", "--show-toplevel"],
    input.runtime,
  );
  if (!topLevel.ok) {
    fail(
      409,
      "worktree_not_found",
      String(topLevel.stderr || "worker worktree does not exist").slice(0, 500),
    );
  }
  const topLevelPath = String(topLevel.stdout ?? "").trim();
  if (
    !topLevelPath ||
    path.posix.resolve(topLevelPath) !== path.posix.resolve(worktreePath)
  ) {
    fail(
      409,
      "worktree_path_conflict",
      "worker worktree is not the verified remote Git repository root",
    );
  }

  const branch = await remoteGit(
    input.host.config,
    worktreePath,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    input.runtime,
  );
  if (!branch.ok || String(branch.stdout ?? "").trim() !== input.branch) {
    fail(
      409,
      "worktree_branch_unverified",
      "worker worktree branch no longer matches the recorded branch",
    );
  }
  return worktreePath;
}

export async function hasRemoteTypecheckScript(input: {
  host: HostRow;
  worktreePath: string;
  runtime: WorkerCheckRuntime;
}): Promise<boolean> {
  const result = await remoteGit(
    input.host.config,
    input.worktreePath,
    ["ls-files", "--error-unmatch", "--", "package.json"],
    input.runtime,
  );
  return result.ok && String(result.stdout ?? "").trim().length > 0;
}
