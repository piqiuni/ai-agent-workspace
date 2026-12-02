import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { env, ensureDataDir } from "./env.js";

export class DelegationWorktreeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorktreeError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationWorktreeError(status, code, message);
}

function runGit(cwd: string, args: string[], timeout = 20_000): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) {
    const message = String(result.stderr ?? result.error?.message ?? "git failed").trim();
    fail(502, "git_failed", `git ${args[0] ?? ""} failed: ${message.slice(0, 500)}`);
  }
  return String(result.stdout ?? "").trim();
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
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

export interface WorkerWorktreeInfo {
  worktreePath: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
}

/**
 * Create one isolated local Git worktree for a writable Worker run. The source
 * checkout is never used as the Worker cwd.
 */
export function createWorkerWorktree(input: {
  repoRoot: string;
  delegationId: string;
  executionId: string;
  baseBranch: string;
}): WorkerWorktreeInfo {
  const repoRoot = path.resolve(input.repoRoot);
  const topLevel = runGit(repoRoot, ["rev-parse", "--show-toplevel"]);
  if (!samePath(topLevel, repoRoot)) {
    fail(409, "workspace_not_repo_root", "verified Workspace must be the Git repository root");
  }
  const baseBranch = input.baseBranch.trim();
  if (!baseBranch || baseBranch.length > 256) {
    fail(409, "worktree_identity_missing", "Workspace has no usable registered branch");
  }
  const baseCommit = runGit(repoRoot, [
    "rev-parse",
    "--verify",
    `${baseBranch}^{commit}`,
  ]);
  if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
    fail(409, "worktree_identity_missing", "registered branch does not resolve to a commit");
  }

  ensureDataDir();
  const worktreeRoot = path.join(env.dataDir, "delegation-worktrees");
  const worktreePath = path.join(worktreeRoot, `worker-${input.executionId}`);
  if (isWithin(repoRoot, worktreePath) || isWithin(worktreePath, repoRoot)) {
    fail(409, "worktree_path_conflict", "Worker worktree would overlap the source checkout");
  }
  if (fs.existsSync(worktreePath)) {
    fail(409, "worktree_path_conflict", "Worker worktree path already exists");
  }
  const branch = `aiaw/worker-${input.delegationId.slice(0, 8)}-${input.executionId.slice(0, 8)}`;
  fs.mkdirSync(worktreeRoot, { recursive: true, mode: 0o700 });
  try {
    runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, baseCommit], 60_000);
  } catch (error) {
    try {
      if (fs.existsSync(worktreePath)) {
        runGit(repoRoot, ["worktree", "remove", "--force", worktreePath], 60_000);
      }
    } catch {
      /* the original Git error is more useful */
    }
    throw error;
  }
  return { worktreePath, branch, baseBranch, baseCommit };
}

export interface WorkerWorktreeEvidence {
  changedFiles: string[];
  diffStat: string;
  dirty: boolean;
}

/**
 * Read bounded, repo-relative evidence from a Worker worktree. This never
 * commits, stages, merges, or pushes.
 */
export function readWorkerWorktreeEvidence(worktreePath: string): WorkerWorktreeEvidence {
  const status = runGit(worktreePath, [
    "-c",
    "core.quotepath=false",
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  const changedFiles: string[] = [];
  for (const line of status.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const raw = line.slice(3).trim();
    if (raw) changedFiles.push(raw);
  }
  const diffStat = runGit(worktreePath, [
    "-c",
    "core.quotepath=false",
    "diff",
    "--stat",
    "--no-color",
    "HEAD",
  ]);
  return {
    changedFiles: [...new Set(changedFiles)].slice(0, 200),
    diffStat: diffStat.slice(0, 4_000),
    dirty: changedFiles.length > 0,
  };
}

export function removeWorkerWorktree(input: {
  repoRoot: string;
  worktreePath: string;
  branch: string;
}): void {
  const repoRoot = path.resolve(input.repoRoot);
  try {
    runGit(repoRoot, ["worktree", "remove", "--force", input.worktreePath], 60_000);
  } catch {
    /* a missing worktree is already clean */
  }
  try {
    runGit(repoRoot, ["branch", "-D", input.branch], 20_000);
  } catch {
    /* a missing branch is already clean */
  }
}
