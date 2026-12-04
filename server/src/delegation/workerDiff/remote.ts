import path from "node:path";
import type { HostConfig } from "../../db.js";
import type { WorkerWorktreeRuntime } from "../../delegationWorktree.js";
import { runRemoteAsync } from "../../rpc/host-connection.js";
import {
  WORKER_DIFF_BINARY_PROBE_BYTES,
  WORKER_DIFF_MAX_BYTES,
  WORKER_DIFF_MAX_STAT_BYTES,
  WORKER_DIFF_STATUS_MAX_BYTES,
  WORKER_DIFF_TIMEOUT_MS,
  boundedUtf8,
  fail,
  redactDiffText,
  type BoundedText,
  type UntrackedRead,
} from "./types.js";

const REMOTE_WORKTREE_VERIFY_SCRIPT = `
set -eu
root=$1
target=$2
repo=$3
resolve() {
  if command -v realpath >/dev/null 2>&1; then
    realpath -- "$1"
  elif command -v readlink >/dev/null 2>&1 && readlink -f -- "$1" >/dev/null 2>&1; then
    readlink -f -- "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' -- "$1"
  else
    return 5
  fi
}
[ -d "$target" ] || exit 4
[ ! -L "$target" ] || exit 7
real_root=$(resolve "$root") || exit 5
real_target=$(resolve "$target") || exit 5
real_repo=$(resolve "$repo") || exit 5
case "$real_target" in "$real_root"/?*) ;; *) exit 7 ;; esac
case "$real_target" in "$real_repo"|"$real_repo"/*) exit 7 ;; esac
case "$real_repo" in "$real_target"|"$real_target"/*) exit 7 ;; esac
printf '%s\n' "$real_target"
`;

const REMOTE_DIFF_SCRIPT = `
set -eu
GIT_OPTIONAL_LOCKS=0 git -C "$1" -c core.quotepath=false diff --no-color --no-ext-diff --no-textconv HEAD | head -c "$2"
`;

const REMOTE_DIFF_STAT_SCRIPT = `
set -eu
GIT_OPTIONAL_LOCKS=0 git -C "$1" -c core.quotepath=false diff --stat --no-color --no-ext-diff --no-textconv HEAD | head -c "$2"
`;

const REMOTE_STATUS_SCRIPT = `
set -eu
GIT_OPTIONAL_LOCKS=0 git -C "$1" -c core.quotepath=false status --porcelain --untracked-files=all -z | head -c "$2"
`;

const REMOTE_UNTRACKED_READ_SCRIPT = `
set -eu
worktree=$1
rel=$2
limit=$3
resolve() {
  if command -v realpath >/dev/null 2>&1; then
    realpath -- "$1"
  elif command -v readlink >/dev/null 2>&1 && readlink -f -- "$1" >/dev/null 2>&1; then
    readlink -f -- "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' -- "$1"
  else
    return 5
  fi
}
[ -d "$worktree" ] || exit 6
real_root=$(resolve "$worktree") || exit 5
target="$worktree/$rel"
if [ -L "$target" ]; then exit 9; fi
if [ ! -f "$target" ]; then exit 8; fi
real_target=$(resolve "$target") || exit 5
case "$real_target" in "$real_root"/?*) ;; *) exit 9 ;; esac
size=$(wc -c < "$target") || exit 5
printf 'size=%s\n' "$size"
if [ "$limit" -gt 0 ]; then head -c "$limit" "$target"; fi
`;

function remoteDiagnostic(result: { stderr: string; timedOut: boolean }): string {
  const diagnostic = redactDiffText(String(result.stderr ?? "").trim());
  if (diagnostic) return diagnostic.slice(0, 500);
  return result.timedOut ? "remote git command timed out" : "remote git command failed";
}

export async function verifyRemoteWorktree(
  config: HostConfig,
  repoRoot: string,
  worktreePath: string,
  runtime: WorkerWorktreeRuntime,
): Promise<void> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(
    config,
    [
      "sh",
      "-c",
      REMOTE_WORKTREE_VERIFY_SCRIPT,
      "sh",
      path.posix.dirname(worktreePath),
      worktreePath,
      repoRoot,
    ],
    WORKER_DIFF_TIMEOUT_MS,
    10,
  );
  if (result.code === 4) {
    fail(409, "worktree_not_found", "this worker has no worktree to inspect");
  }
  if (result.code === 7) {
    fail(409, "worktree_path_conflict", "worker worktree escapes its private root");
  }
  if (result.code === 5) {
    fail(
      409,
      "platform_unsupported",
      "Host cannot resolve the worker worktree path with read-only tools",
    );
  }
  if (!result.ok) {
    fail(502, "host_offline", remoteDiagnostic(result));
  }
}

async function remoteBounded(
  config: HostConfig,
  script: string,
  target: string,
  maximum: number,
  runtime: WorkerWorktreeRuntime,
  label: string,
): Promise<BoundedText> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(
    config,
    ["sh", "-c", script, "sh", target, String(maximum + 1)],
    WORKER_DIFF_TIMEOUT_MS,
    10,
  );
  if (!result.ok) {
    fail(502, "host_offline", remoteDiagnostic(result));
  }
  if (!result.stdout && /\b(fatal|error):/i.test(result.stderr)) {
    fail(502, "git_failed", `${label} failed: ${remoteDiagnostic(result)}`);
  }
  return boundedUtf8(String(result.stdout ?? ""), maximum);
}

export async function readRemoteWorktreeGitOutputs(
  config: HostConfig,
  worktreePath: string,
  runtime: WorkerWorktreeRuntime,
): Promise<{
  patch: BoundedText;
  stat: BoundedText;
  status: BoundedText;
}> {
  const patch = await remoteBounded(
    config,
    REMOTE_DIFF_SCRIPT,
    worktreePath,
    WORKER_DIFF_MAX_BYTES,
    runtime,
    "git diff",
  );
  const stat = await remoteBounded(
    config,
    REMOTE_DIFF_STAT_SCRIPT,
    worktreePath,
    WORKER_DIFF_MAX_STAT_BYTES,
    runtime,
    "git diff --stat",
  );
  const status = await remoteBounded(
    config,
    REMOTE_STATUS_SCRIPT,
    worktreePath,
    WORKER_DIFF_STATUS_MAX_BYTES,
    runtime,
    "git status",
  );
  return { patch, stat, status };
}

export async function readRemoteUntrackedFile(
  config: HostConfig,
  worktreePath: string,
  relativePath: string,
  maximum: number,
  runtime: WorkerWorktreeRuntime,
): Promise<UntrackedRead | null> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(
    config,
    [
      "sh",
      "-c",
      REMOTE_UNTRACKED_READ_SCRIPT,
      "sh",
      worktreePath,
      relativePath,
      String(Math.max(0, maximum)),
    ],
    WORKER_DIFF_TIMEOUT_MS,
    10,
  );
  if (result.code === 8 || result.code === 9) return null;
  if (!result.ok) {
    fail(502, "host_offline", remoteDiagnostic(result));
  }
  const newline = result.stdout.indexOf("\n");
  if (newline <= 0 || !result.stdout.startsWith("size=")) {
    fail(502, "git_failed", "Host did not report the untracked file size");
  }
  const size = Number(result.stdout.slice("size=".length, newline).trim());
  if (!Number.isSafeInteger(size) || size < 0) {
    fail(502, "git_failed", "Host reported an invalid untracked file size");
  }
  const data = Buffer.from(result.stdout.slice(newline + 1), "utf8");
  return {
    data,
    size,
    truncated: size > data.length,
    binary: data.subarray(0, WORKER_DIFF_BINARY_PROBE_BYTES).includes(0),
  };
}
