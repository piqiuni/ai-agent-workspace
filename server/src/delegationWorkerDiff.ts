import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getDelegation, getHost, getWorkspace, type HostConfig } from "./db.js";
import { env } from "./env.js";
import {
  isTerminalRuntimeState,
  redactRuntimeSecrets,
} from "./delegationRuntime.js";
import {
  getCodexWorkerRun,
  type CodexWorkerRun,
} from "./delegationWorkerStore.js";
import {
  remoteWorkerWorktreePath,
  remoteWorktreeOverlapsRepo,
  type WorkerWorktreeRuntime,
} from "./delegationWorktree.js";
import { sameHostPath, verifyScopedHostRealPath } from "./hostPathRealPath.js";
import { verifiedWorkspaceScope } from "./hostPathScope.js";
import { isHostDisabled } from "./hostDisabled.js";
import { redactAbsolutePaths } from "./probe.js";
import { runRemoteAsync } from "./rpc/host-connection.js";

export const WORKER_DIFF_VERSION = "worker-diff-v1";
export const WORKER_DIFF_MAX_BYTES = 128 * 1024;
export const WORKER_DIFF_MAX_STAT_BYTES = 4_000;

const WORKER_EXECUTION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER_BRANCH_PREFIX = "aiaw/worker-";
const WORKER_DIFF_MAX_FILES = 200;
const WORKER_DIFF_FILES_TEXT_MAX = 16 * 1024;
const WORKER_DIFF_MAX_UNTRACKED_FILES = 20;
const WORKER_DIFF_BINARY_PROBE_BYTES = 8_000;
const WORKER_DIFF_TIMEOUT_MS = 20_000;
const WORKER_DIFF_STATUS_MAX_BYTES = 64 * 1024;
const WORKER_DIFF_STDERR_MAX_BYTES = 8 * 1024;

export interface WorkerDiffDocument {
  version: typeof WORKER_DIFF_VERSION;
  transport: "local" | "ssh";
  branch: string;
  baseBranch: string;
  baseCommit: string;
  patch: string;
  stat: string;
  changedFiles: string[];
  bytes: number;
  truncated: boolean;
}

export class DelegationWorkerDiffError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerDiffError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerDiffError(status, code, message);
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

function sameLocalPath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
}

function boundedUtf8(value: string, maximum: number): {
  text: string;
  bytes: number;
  truncated: boolean;
} {
  const buffer = Buffer.from(value, "utf8");
  if (buffer.length <= maximum) {
    return { text: value, bytes: buffer.length, truncated: false };
  }
  const bounded = buffer.subarray(0, maximum).toString("utf8");
  return { text: bounded, bytes: Buffer.byteLength(bounded, "utf8"), truncated: true };
}

function redactDiffText(value: string): string {
  const sentinel = "__AIAW_DEV_NULL__";
  return redactRuntimeSecrets(
    redactAbsolutePaths(value.replace(/\/dev\/null(?![\/\w.-])/g, sentinel)) ?? "",
  ).replaceAll(sentinel, "/dev/null");
}

interface BoundedProcessResult {
  text: string;
  bytes: number;
  truncated: boolean;
  code: number | null;
  timedOut: boolean;
  stderr: string;
  error: string | null;
}

/**
 * Collect at most `maximum + 1` bytes from a read-only child process, then
 * terminate it. Large repository diffs are never buffered in full.
 */
function runBounded(
  command: string,
  args: string[],
  maximum: number,
  timeoutMs = WORKER_DIFF_TIMEOUT_MS,
): Promise<BoundedProcessResult> {
  return new Promise<BoundedProcessResult>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | null = null;

    const finish = (code: number | null, error?: Error): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const collected = Buffer.concat(chunks);
      const bounded = collected.subarray(0, Math.min(collected.length, maximum));
      resolve({
        text: bounded.toString("utf8"),
        bytes: bounded.length,
        truncated: truncated || collected.length > maximum,
        code,
        timedOut,
        stderr,
        error: error ? error.message : null,
      });
    };

    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      });
    } catch (error) {
      resolve({
        text: "",
        bytes: 0,
        truncated: false,
        code: null,
        timedOut: false,
        stderr: "",
        error: (error as Error).message,
      });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill("SIGTERM");
      } catch {
        /* bounded read-only probe */
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = maximum + 1 - size;
      if (room > 0) {
        const part = chunk.subarray(0, room);
        chunks.push(part);
        size += part.length;
      }
      if (size > maximum) {
        truncated = true;
        try {
          child.kill("SIGTERM");
        } catch {
          /* the bounded output is already sufficient */
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(stderr, "utf8") >= WORKER_DIFF_STDERR_MAX_BYTES) return;
      stderr += chunk
        .subarray(0, Math.max(0, WORKER_DIFF_STDERR_MAX_BYTES - Buffer.byteLength(stderr, "utf8")))
        .toString("utf8");
    });
    child.once("error", (error) => finish(null, error));
    child.once("close", (code) => finish(code));
  });
}

function gitFailureMessage(result: BoundedProcessResult): string {
  const diagnostic = result.stderr.trim();
  if (diagnostic) return redactDiffText(diagnostic).slice(0, 500);
  if (result.error) return redactDiffText(result.error).slice(0, 500);
  if (result.timedOut) return "git command timed out";
  return `git command exited with code ${result.code ?? "unknown"}`;
}

function assertBoundedGitSucceeded(result: BoundedProcessResult, label: string): void {
  if (result.error) {
    fail(
      502,
      "git_failed",
      `${label} failed: ${redactDiffText(result.error).slice(0, 500)}`,
    );
  }
  if (result.timedOut) fail(502, "git_failed", `${label} timed out`);
  if (!result.truncated && result.code !== 0) {
    fail(502, "git_failed", `${label} failed: ${gitFailureMessage(result)}`);
  }
}

function decodeGitQuotedPath(value: string): string {
  if (!(value.startsWith('"') && value.endsWith('"')) || value.length < 2) return value;
  const inner = value.slice(1, -1);
  let result = "";
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner[index];
    if (character !== "\\") {
      result += character;
      continue;
    }
    const escaped = inner[index + 1];
    if (escaped === undefined) break;
    index += 1;
    switch (escaped) {
      case "n":
        result += "\n";
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "v":
        result += "\v";
        break;
      default:
        result += escaped;
        break;
    }
  }
  return result;
}

function safeRepoRelativePath(value: string): boolean {
  if (!value || value.length > 1_024) return false;
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(value) ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return false;
  }
  return !value.split(/[\\/]/).some((segment) => segment === ".." || segment === "");
}

interface GitStatusSummary {
  changedFiles: string[];
  untrackedFiles: string[];
  untrackedOmitted: boolean;
  truncated: boolean;
}

function parseGitStatus(statusText: string): GitStatusSummary {
  const nulTerminated = statusText.includes("\0");
  const records = nulTerminated
    ? statusText.split("\0")
    : statusText.split(/\r?\n/);
  const changedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  let filesTextLength = 0;
  let untrackedOmitted = false;
  let changedFilesFull = false;
  for (const record of records) {
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    if (!/^[ MADRCU?!]{2}$/.test(status) || record[2] !== " ") continue;
    let raw = record.slice(3);
    if (!nulTerminated) {
      raw = raw.replace(/\r$/, "");
      if (raw.startsWith('"') && raw.endsWith('"')) raw = decodeGitQuotedPath(raw);
    }
    if (status[0] === "R" || status[0] === "C") {
      const separator = raw.lastIndexOf(" -> ");
      if (separator >= 0) raw = raw.slice(separator + 4);
    }
    if (!safeRepoRelativePath(raw)) continue;
    if (status === "??") {
      if (untrackedFiles.length < WORKER_DIFF_MAX_UNTRACKED_FILES) {
        untrackedFiles.push(raw);
      } else {
        untrackedOmitted = true;
      }
    }
    if (!changedFilesFull) {
      const redacted = redactDiffText(raw);
      if (
        redacted &&
        redacted.length <= 1_024 &&
        filesTextLength + redacted.length <= WORKER_DIFF_FILES_TEXT_MAX
      ) {
        changedFiles.push(redacted);
        filesTextLength += redacted.length;
        if (changedFiles.length >= WORKER_DIFF_MAX_FILES) changedFilesFull = true;
      }
    }
  }
  return {
    changedFiles: [...new Set(changedFiles)],
    untrackedFiles: [...new Set(untrackedFiles)],
    untrackedOmitted,
    truncated: untrackedOmitted,
  };
}

function localWorktreePath(executionId: string): string {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(409, "worktree_path_invalid", "worker execution id is not usable as a worktree path");
  }
  const root = path.resolve(env.dataDir, "delegation-worktrees");
  const target = path.resolve(root, `worker-${executionId}`);
  if (!isWithin(root, target)) {
    fail(409, "worktree_path_conflict", "worker worktree path escapes the delegated worktree root");
  }
  return target;
}

async function verifyLocalWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  if (
    isWithin(repoRoot, worktreePath) ||
    isWithin(worktreePath, repoRoot) ||
    sameLocalPath(repoRoot, worktreePath)
  ) {
    fail(409, "worktree_path_conflict", "worker worktree overlaps the source checkout");
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(worktreePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      fail(409, "worktree_not_found", "this worker has no worktree to inspect");
    }
    fail(409, "worktree_path_unverified", "worker worktree path cannot be inspected safely");
  }
  if (stat.isSymbolicLink()) {
    fail(409, "worktree_path_conflict", "worker worktree path is a symbolic link");
  }
  if (!stat.isDirectory()) {
    fail(409, "worktree_path_conflict", "worker worktree path is not a directory");
  }

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(path.dirname(worktreePath));
    realTarget = fs.realpathSync(worktreePath);
  } catch {
    fail(409, "worktree_path_unverified", "worker worktree path cannot be resolved safely");
  }
  if (!isWithin(realRoot, realTarget)) {
    fail(409, "worktree_path_conflict", "worker worktree resolves outside its private root");
  }

  const topLevel = await runBounded(
    "git",
    ["-C", worktreePath, "rev-parse", "--show-toplevel"],
    16 * 1024,
  );
  assertBoundedGitSucceeded(topLevel, "git rev-parse --show-toplevel");
  const reported = topLevel.text.trim();
  if (!reported || !sameLocalPath(reported, realTarget)) {
    fail(409, "worktree_path_unverified", "worker directory is not the Git worktree root");
  }
}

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

async function verifyRemoteWorktree(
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
): Promise<{ text: string; bytes: number; truncated: boolean }> {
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

interface UntrackedRead {
  data: Buffer;
  size: number;
  truncated: boolean;
  binary: boolean;
}

interface UntrackedStat {
  path: string;
  binary: boolean;
  lines: number;
  size: number;
}

interface BuiltUntrackedPatch {
  text: string;
  bytes: number;
  truncated: boolean;
  stats: UntrackedStat[];
}

function readLocalUntrackedFile(
  worktreePath: string,
  relativePath: string,
  maximum: number,
): UntrackedRead | null {
  let target: string;
  try {
    target = path.resolve(worktreePath, relativePath);
    if (!isWithin(path.resolve(worktreePath), target)) return null;
  } catch {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return null;

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = fs.realpathSync(worktreePath);
    realTarget = fs.realpathSync(target);
  } catch {
    return null;
  }
  if (!isWithin(realRoot, realTarget)) return null;

  const count = Math.max(0, Math.min(stat.size, Math.max(0, maximum)));
  const data = Buffer.alloc(count);
  let bytesRead = 0;
  if (count > 0) {
    try {
      const fd = fs.openSync(target, "r");
      try {
        bytesRead = fs.readSync(fd, data, 0, count, 0);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  }
  const bounded = data.subarray(0, bytesRead);
  return {
    data: bounded,
    size: stat.size,
    truncated: stat.size > bytesRead,
    binary: bounded.subarray(0, WORKER_DIFF_BINARY_PROBE_BYTES).includes(0),
  };
}

async function readRemoteUntrackedFile(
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

async function buildUntrackedPatch(
  paths: string[],
  omitted: boolean,
  maximum: number,
  read: (relativePath: string, limit: number) => Promise<UntrackedRead | null>,
): Promise<BuiltUntrackedPatch> {
  let text = "";
  let truncated = omitted;
  const stats: UntrackedStat[] = [];
  for (const relativePath of paths.slice(0, WORKER_DIFF_MAX_UNTRACKED_FILES)) {
    const remaining = maximum - Buffer.byteLength(text, "utf8");
    const baseHeader =
      `diff --git a/${relativePath} b/${relativePath}\nnew file mode 100644\n`;
    const baseHeaderBytes = Buffer.byteLength(baseHeader, "utf8");
    if (remaining <= baseHeaderBytes) {
      truncated = true;
      break;
    }
    const readLimit = Math.max(0, remaining - baseHeaderBytes - 96);
    const file = await read(relativePath, readLimit);
    if (!file) {
      truncated = true;
      continue;
    }
    if (file.binary) {
      const block = `${baseHeader}Binary files /dev/null and b/${relativePath} differ\n`;
      if (Buffer.byteLength(block, "utf8") > remaining) {
        truncated = true;
        break;
      }
      text += block;
      stats.push({
        path: relativePath,
        binary: true,
        lines: 0,
        size: file.size,
      });
      continue;
    }

    if (file.size === 0) {
      text += baseHeader;
      stats.push({
        path: relativePath,
        binary: false,
        lines: 0,
        size: 0,
      });
      continue;
    }

    const headerTail = `--- /dev/null\n+++ b/${relativePath}\n`;
    const headerBytes = baseHeaderBytes + Buffer.byteLength(headerTail, "utf8");
    if (remaining <= headerBytes + 32) {
      truncated = true;
      continue;
    }
    const content = file.data
      .subarray(0, readLimit)
      .toString("utf8")
      .replace(/\r\n/g, "\n");
    const lines = content.endsWith("\n")
      ? content.slice(0, -1).split("\n")
      : content.split("\n");
    const bodyBudget = remaining - headerBytes - 96;
    let body = "";
    let emitted = 0;
    for (const line of lines) {
      const addition = `+${line}\n`;
      if (
        Buffer.byteLength(body, "utf8") + Buffer.byteLength(addition, "utf8") >
        bodyBudget
      ) {
        truncated = true;
        break;
      }
      body += addition;
      emitted += 1;
    }
    if (emitted === 0) {
      text += baseHeader;
      stats.push({
        path: relativePath,
        binary: false,
        lines: 0,
        size: file.size,
      });
      truncated = true;
      continue;
    }
    const contentTruncated =
      file.truncated ||
      file.size > readLimit ||
      emitted < lines.length;
    if (contentTruncated) truncated = true;
    const hunk = `@@ -0,0 +1,${emitted} @@\n`;
    let block = `${baseHeader}${headerTail}${hunk}${body}`;
    if (!contentTruncated && !content.endsWith("\n")) {
      const marker = "\\ No newline at end of file\n";
      if (Buffer.byteLength(block, "utf8") + Buffer.byteLength(marker, "utf8") <= remaining) {
        block += marker;
      } else {
        truncated = true;
      }
    }
    if (Buffer.byteLength(block, "utf8") > remaining) {
      truncated = true;
      break;
    }
    text += block;
    stats.push({
      path: relativePath,
      binary: false,
      lines: emitted,
      size: file.size,
    });
  }
  return {
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated,
    stats,
  };
}

function renderUntrackedStat(stats: UntrackedStat[], maximum: number): string {
  const lines: string[] = [];
  let bytes = 0;
  let files = 0;
  let insertions = 0;
  for (const stat of stats) {
    const line = stat.binary
      ? ` ${stat.path} | Bin 0 -> ${stat.size} bytes`
      : ` ${stat.path} | ${stat.lines} +`;
    const addition = Buffer.byteLength(`${line}\n`, "utf8");
    if (bytes + addition > maximum - 80) break;
    lines.push(line);
    bytes += addition;
    files += 1;
    insertions += stat.lines;
  }
  if (files === 0) return "";
  const insertionText =
    insertions > 0
      ? `, ${insertions} insertion${insertions === 1 ? "" : "s"}(+)`
      : "";
  const summary = ` ${files} file${files === 1 ? "" : "s"} changed${insertionText}`;
  return `${lines.join("\n")}\n${summary}`;
}

function worktreeIdentity(run: CodexWorkerRun): {
  branch: string;
  baseBranch: string;
  baseCommit: string;
} {
  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  const worktree =
    worker && typeof worker === "object"
      ? (worker as Record<string, unknown>).worktree
      : null;
  if (!worktree || typeof worktree !== "object" || Array.isArray(worktree)) {
    fail(409, "worktree_not_found", "this worker has no isolated worktree to inspect");
  }
  const record = worktree as Record<string, unknown>;
  const branch = typeof record.branch === "string" ? record.branch.trim() : "";
  const baseBranch = typeof record.baseBranch === "string" ? record.baseBranch.trim() : "";
  const baseCommit = typeof record.baseCommit === "string" ? record.baseCommit.trim() : "";
  if (!branch) {
    fail(409, "worktree_not_found", "this worker has no isolated worktree to inspect");
  }
  if (
    branch.length > 256 ||
    !branch.startsWith(WORKER_BRANCH_PREFIX) ||
    /\s|[\u0000-\u001f]/u.test(branch)
  ) {
    fail(409, "worktree_branch_unverified", "worker worktree branch is not owned by this adapter");
  }
  if (!baseBranch || baseBranch.length > 256 || /\s|[\u0000-\u001f]/u.test(baseBranch)) {
    fail(409, "worktree_branch_unverified", "worker base branch is malformed");
  }
  if (!/^[0-9a-f]{40,64}$/i.test(baseCommit)) {
    fail(409, "worktree_branch_unverified", "worker base commit is malformed");
  }
  return { branch, baseBranch, baseCommit };
}

/**
 * Read a bounded, redacted diff for one terminal Codex Worker worktree.
 *
 * The request contributes only a delegation id and execution id. The actual
 * path is re-derived from the persisted worker identity, the current Host and
 * Workspace mapping, and the private worktree root. Nothing is staged,
 * committed, merged, checked out, or cleaned.
 */
export async function readCodexWorkerWorktreeDiff(
  userId: string,
  delegationId: string,
  executionId: string,
  runtime: WorkerWorktreeRuntime = {},
): Promise<WorkerDiffDocument> {
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    fail(409, "worktree_path_invalid", "worker execution id is not usable as a worktree path");
  }
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  if (!isTerminalRuntimeState(run.state)) {
    fail(409, "worker_not_terminal", "only a terminal worker can expose its worktree diff");
  }
  if (run.worktreeCleanup) {
    fail(409, "already_cleaned", "worker worktree cleanup was already recorded");
  }
  const identity = worktreeIdentity(run);

  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  if (
    run.hostId !== delegation.targetHostId ||
    run.workspaceId !== delegation.targetWorkspaceId
  ) {
    fail(409, "worker_scope_changed", "worker run no longer matches the delegation target");
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(409, "host_missing", "target Host is missing");
  if (isHostDisabled(host.config)) fail(409, "host_disabled", "target Host is disabled");
  if (host.config.kind !== "local" && host.config.kind !== "ssh") {
    fail(
      409,
      "platform_unsupported",
      "Worker diff supports local and SSH Hosts only",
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
      fail(
        409,
        "workspace_root_changed",
        "Workspace root no longer matches the delegation's verified root",
      );
    }
  } catch {
    fail(409, "path_unverified", "Workspace root cannot be compared with the delegation root");
  }
  if (workspace.branch && identity.branch === workspace.branch) {
    fail(409, "worktree_branch_unverified", "worker branch collides with the source checkout branch");
  }

  const repoRoot = await verifyScopedHostRealPath(host.config, scope, scope.root, runtime);

  let patch: { text: string; bytes: number; truncated: boolean };
  let stat: { text: string; bytes: number; truncated: boolean };
  let status: { text: string; bytes: number; truncated: boolean };
  let worktreePath: string;

  if (host.config.kind === "ssh") {
    worktreePath = remoteWorkerWorktreePath({
      executionId,
      homePath: scope.semantics.homePath,
    });
    if (!path.posix.isAbsolute(worktreePath)) {
      fail(409, "worktree_path_unverified", "worker worktree path is not absolute");
    }
    if (remoteWorktreeOverlapsRepo(repoRoot, worktreePath)) {
      fail(409, "worktree_path_conflict", "worker worktree overlaps the source checkout");
    }
    await verifyRemoteWorktree(host.config, repoRoot, worktreePath, runtime);

    patch = await remoteBounded(
      host.config,
      REMOTE_DIFF_SCRIPT,
      worktreePath,
      WORKER_DIFF_MAX_BYTES,
      runtime,
      "git diff",
    );
    stat = await remoteBounded(
      host.config,
      REMOTE_DIFF_STAT_SCRIPT,
      worktreePath,
      WORKER_DIFF_MAX_STAT_BYTES,
      runtime,
      "git diff --stat",
    );
    status = await remoteBounded(
      host.config,
      REMOTE_STATUS_SCRIPT,
      worktreePath,
      WORKER_DIFF_STATUS_MAX_BYTES,
      runtime,
      "git status",
    );
  } else {
    worktreePath = localWorktreePath(executionId);
    await verifyLocalWorktree(repoRoot, worktreePath);

    const diff = await runBounded(
      "git",
      [
        "-C",
        worktreePath,
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "HEAD",
      ],
      WORKER_DIFF_MAX_BYTES,
    );
    if (diff.error) {
      fail(
        502,
        "git_failed",
        `git diff failed: ${redactDiffText(diff.error).slice(0, 500)}`,
      );
    }
    if (!diff.truncated && diff.timedOut) fail(502, "git_failed", "git diff timed out");
    if (!diff.truncated && diff.code !== 0) {
      fail(502, "git_failed", `git diff failed: ${gitFailureMessage(diff)}`);
    }
    patch = {
      text: diff.text,
      bytes: diff.bytes,
      truncated: diff.truncated,
    };

    const diffStat = await runBounded(
      "git",
      [
        "-C",
        worktreePath,
        "-c",
        "core.quotepath=false",
        "diff",
        "--stat",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "HEAD",
      ],
      WORKER_DIFF_MAX_STAT_BYTES,
    );
    assertBoundedGitSucceeded(diffStat, "git diff --stat");
    stat = {
      text: diffStat.text,
      bytes: diffStat.bytes,
      truncated: diffStat.truncated,
    };

    const gitStatus = await runBounded(
      "git",
      [
        "-C",
        worktreePath,
        "-c",
        "core.quotepath=false",
        "status",
        "--porcelain",
        "--untracked-files=all",
        "-z",
      ],
      WORKER_DIFF_STATUS_MAX_BYTES,
    );
    assertBoundedGitSucceeded(gitStatus, "git status");
    status = {
      text: gitStatus.text,
      bytes: gitStatus.bytes,
      truncated: gitStatus.truncated,
    };
  }

  const statusSummary = parseGitStatus(status.text);
  const untracked = await buildUntrackedPatch(
    statusSummary.untrackedFiles,
    statusSummary.untrackedOmitted,
    WORKER_DIFF_MAX_BYTES,
    host.config.kind === "ssh"
      ? async (relativePath, limit) =>
          readRemoteUntrackedFile(host.config, worktreePath, relativePath, limit, runtime)
      : async (relativePath, limit) =>
          readLocalUntrackedFile(worktreePath, relativePath, limit),
  );

  const redactedUntrackedPatch = boundedUtf8(
    redactDiffText(untracked.text),
    WORKER_DIFF_MAX_BYTES,
  );
  const redactedTrackedPatch = boundedUtf8(
    redactDiffText(patch.text),
    Math.max(0, WORKER_DIFF_MAX_BYTES - redactedUntrackedPatch.bytes),
  );
  let combinedPatch = redactedTrackedPatch.text;
  if (combinedPatch && redactedUntrackedPatch.text && !combinedPatch.endsWith("\n")) {
    combinedPatch += "\n";
  }
  combinedPatch += redactedUntrackedPatch.text;
  const finalPatch = boundedUtf8(combinedPatch, WORKER_DIFF_MAX_BYTES);

  const untrackedStatText = renderUntrackedStat(
    untracked.stats,
    WORKER_DIFF_MAX_STAT_BYTES,
  );
  const redactedUntrackedStat = boundedUtf8(
    redactDiffText(untrackedStatText),
    WORKER_DIFF_MAX_STAT_BYTES,
  );
  const redactedTrackedStat = boundedUtf8(
    redactDiffText(stat.text).trim(),
    Math.max(0, WORKER_DIFF_MAX_STAT_BYTES - redactedUntrackedStat.bytes),
  );
  let combinedStat = redactedTrackedStat.text;
  if (combinedStat && redactedUntrackedStat.text) combinedStat += "\n";
  combinedStat += redactedUntrackedStat.text;
  const finalStat = boundedUtf8(combinedStat, WORKER_DIFF_MAX_STAT_BYTES);

  return {
    version: WORKER_DIFF_VERSION,
    transport: host.config.kind === "ssh" ? "ssh" : "local",
    branch: identity.branch,
    baseBranch: identity.baseBranch,
    baseCommit: identity.baseCommit,
    patch: finalPatch.text,
    stat: finalStat.text,
    changedFiles: statusSummary.changedFiles,
    bytes: finalPatch.bytes,
    truncated:
      patch.truncated ||
      redactedTrackedPatch.truncated ||
      untracked.truncated ||
      redactedUntrackedPatch.truncated ||
      finalPatch.truncated ||
      status.truncated ||
      statusSummary.truncated,
  };
}
