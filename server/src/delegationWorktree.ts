import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { env, ensureDataDir } from "./env.js";
import type { HostConfig } from "./db.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-connection.js";
import { quote } from "./rpc/ssh.js";

const REMOTE_WORKTREE_TIMEOUT_MS = 60_000;
const REMOTE_GIT_TIMEOUT_MS = 20_000;
const REMOTE_PROBE_TIMEOUT_MS = 15_000;
const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REMOTE_DIFF_MAX_BYTES = 4_000;
const REMOTE_CHANGED_FILES_MAX = 200;

export interface WorkerWorktreeRuntime {
  /** Test seam for deterministic SSH fixtures. */
  runRemoteAsync?: (
    config: HostConfig,
    command: string[],
    timeoutMs?: number,
    connectTimeoutSeconds?: number,
  ) => Promise<RemoteAsyncResult>;
}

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

function isPosixWithin(parent: string, child: string): boolean {
  const relative = path.posix.relative(path.posix.resolve(parent), path.posix.resolve(child));
  return (
    relative.length > 0 &&
    !relative.startsWith("../") &&
    relative !== ".." &&
    !path.posix.isAbsolute(relative)
  );
}

export function remoteWorkerWorktreePath(input: {
  executionId: string;
  homePath?: string | null;
}): string {
  const home = String(input.homePath ?? "").trim();
  if (home && path.posix.isAbsolute(home)) {
    return path.posix.join(
      home,
      ".ai-agent-workspace",
      "delegation-worktrees",
      `worker-${input.executionId}`,
    );
  }
  // No Host-reported home: use a deterministic private path under /tmp. The
  // permission bits still keep the worktree private, and cleanup removes it.
  return path.posix.join(
    "/tmp",
    "aiaw-worker-worktrees",
    `worker-${input.executionId}`,
  );
}

export function remoteWorktreeOverlapsRepo(
  repoRoot: string,
  worktreePath: string,
): boolean {
  return (
    isPosixWithin(repoRoot, worktreePath) ||
    isPosixWithin(worktreePath, repoRoot) ||
    path.posix.resolve(worktreePath) === path.posix.resolve(repoRoot)
  );
}

async function runRemoteGit(
  config: HostConfig,
  repoRoot: string,
  args: string[],
  timeoutMs: number,
  runtime: WorkerWorktreeRuntime,
): Promise<RemoteAsyncResult> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  return run(config, ["git", "-C", repoRoot, ...args], timeoutMs, 10);
}

async function remoteGit(
  config: HostConfig,
  repoRoot: string,
  args: string[],
  timeoutMs: number,
  runtime: WorkerWorktreeRuntime,
): Promise<string> {
  const result = await runRemoteGit(config, repoRoot, args, timeoutMs, runtime);
  if (!result.ok) {
    const diagnostic = String(result.stderr || result.stdout || "").trim();
    const message = diagnostic
      ? diagnostic.slice(0, 500)
      : result.timedOut
        ? "remote git command timed out"
        : "remote git command failed";
    fail(502, "git_failed", `git ${args[0] ?? "command"} failed: ${message}`);
  }
  return String(result.stdout ?? "").trim();
}

/**
 * Create an isolated Git worktree on an SSH Host. `repoRoot` must already be
 * the Host-verified Workspace root; this function re-checks it with Git and
 * never accepts a browser-supplied path.
 */
export async function createRemoteWorkerWorktree(
  input: {
    config: HostConfig;
    repoRoot: string;
    delegationId: string;
    executionId: string;
    baseBranch: string;
    homePath?: string | null;
  },
  runtime: WorkerWorktreeRuntime = {},
): Promise<WorkerWorktreeInfo> {
  const repoRoot = String(input.repoRoot ?? "").trim();
  if (!path.posix.isAbsolute(repoRoot)) {
    fail(409, "workspace_not_repo_root", "verified Workspace must be an absolute POSIX path");
  }
  if (!WORKER_EXECUTION_ID.test(input.executionId)) {
    fail(409, "worktree_identity_missing", "worker execution id is not a UUID");
  }
  const baseBranch = String(input.baseBranch ?? "").trim();
  if (!baseBranch || baseBranch.length > 256) {
    fail(409, "worktree_identity_missing", "Workspace has no usable registered branch");
  }

  const topLevel = await remoteGit(
    input.config,
    repoRoot,
    ["rev-parse", "--show-toplevel"],
    REMOTE_GIT_TIMEOUT_MS,
    runtime,
  );
  if (path.posix.resolve(topLevel) !== path.posix.resolve(repoRoot)) {
    fail(409, "workspace_not_repo_root", "verified Workspace must be the Git repository root");
  }
  const baseCommit = await remoteGit(
    input.config,
    repoRoot,
    ["rev-parse", "--verify", `${baseBranch}^{commit}`],
    REMOTE_GIT_TIMEOUT_MS,
    runtime,
  );
  if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
    fail(409, "worktree_identity_missing", "registered branch does not resolve to a commit");
  }

  const worktreePath = remoteWorkerWorktreePath({
    executionId: input.executionId,
    homePath: input.homePath,
  });
  const worktreeRoot = path.posix.dirname(worktreePath);
  if (remoteWorktreeOverlapsRepo(repoRoot, worktreePath)) {
    fail(409, "worktree_path_conflict", "Worker worktree would overlap the source checkout");
  }

  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const probe = await run(
    input.config,
    ["sh", "-c", `test ! -e ${quote(worktreePath)}`],
    REMOTE_PROBE_TIMEOUT_MS,
    10,
  );
  if (!probe.ok) {
    if (probe.code === 1) {
      fail(409, "worktree_path_conflict", "Worker worktree path already exists");
    }
    fail(
      502,
      "worktree_probe_failed",
      String(probe.stderr || "could not inspect the remote worktree path").slice(0, 500),
    );
  }
  const mkdir = await run(
    input.config,
    ["mkdir", "-p", "-m", "700", worktreeRoot],
    REMOTE_PROBE_TIMEOUT_MS,
    10,
  );
  if (!mkdir.ok) {
    fail(
      502,
      "worktree_setup_failed",
      String(mkdir.stderr || "could not create the remote worktree root").slice(0, 500),
    );
  }

  const branch = `aiaw/worker-${input.delegationId.slice(0, 8)}-${input.executionId.slice(0, 8)}`;
  try {
    await remoteGit(
      input.config,
      repoRoot,
      ["worktree", "add", "-b", branch, worktreePath, baseCommit],
      REMOTE_WORKTREE_TIMEOUT_MS,
      runtime,
    );
  } catch (error) {
    try {
      await remoteGit(
        input.config,
        repoRoot,
        ["worktree", "remove", "--force", worktreePath],
        REMOTE_WORKTREE_TIMEOUT_MS,
        runtime,
      );
    } catch {
      /* the original Git error is more useful */
    }
    throw error;
  }
  return { worktreePath, branch, baseBranch, baseCommit };
}

/**
 * Read bounded, repo-relative evidence from a remote Worker worktree. The Git
 * commands run on the SSH Host; no absolute remote path is returned.
 */
export async function readRemoteWorkerWorktreeEvidence(
  config: HostConfig,
  worktreePath: string,
  runtime: WorkerWorktreeRuntime = {},
): Promise<WorkerWorktreeEvidence> {
  const status = await remoteGit(
    config,
    worktreePath,
    ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
    REMOTE_GIT_TIMEOUT_MS,
    runtime,
  );
  const changedFiles: string[] = [];
  for (const line of status.split(/\r?\n/)) {
    if (line.length < 4) continue;
    const raw = line.slice(3).trim();
    if (raw) changedFiles.push(raw);
  }
  const diffStat = await remoteGit(
    config,
    worktreePath,
    ["-c", "core.quotepath=false", "diff", "--stat", "--no-color", "HEAD"],
    REMOTE_GIT_TIMEOUT_MS,
    runtime,
  );
  return {
    changedFiles: [...new Set(changedFiles)].slice(0, REMOTE_CHANGED_FILES_MAX),
    diffStat: diffStat.slice(0, REMOTE_DIFF_MAX_BYTES),
    dirty: changedFiles.length > 0,
  };
}

export interface RemoteWorkerWorktreeRemoval {
  worktreeRemoved: boolean;
  branchRemoved: boolean;
}

export async function removeRemoteWorkerWorktree(
  input: {
    config: HostConfig;
    repoRoot: string;
    worktreePath: string;
    branch: string;
  },
  runtime: WorkerWorktreeRuntime = {},
): Promise<RemoteWorkerWorktreeRemoval> {
  let worktreeRemoved = false;
  try {
    await remoteGit(
      input.config,
      input.repoRoot,
      ["worktree", "remove", "--force", input.worktreePath],
      REMOTE_WORKTREE_TIMEOUT_MS,
      runtime,
    );
    worktreeRemoved = true;
  } catch {
    /* a missing worktree is already clean */
  }
  let branchRemoved = false;
  try {
    await remoteGit(
      input.config,
      input.repoRoot,
      ["branch", "-D", input.branch],
      REMOTE_GIT_TIMEOUT_MS,
      runtime,
    );
    branchRemoved = true;
  } catch {
    /* a missing branch is already clean */
  }
  return { worktreeRemoved, branchRemoved };
}
