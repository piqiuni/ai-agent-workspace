import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { env } from "../../env.js";
import {
  WORKER_DIFF_BINARY_PROBE_BYTES,
  WORKER_DIFF_MAX_BYTES,
  WORKER_DIFF_MAX_STAT_BYTES,
  WORKER_DIFF_STATUS_MAX_BYTES,
  WORKER_DIFF_STDERR_MAX_BYTES,
  WORKER_DIFF_TIMEOUT_MS,
  WORKER_EXECUTION_ID,
  fail,
  isWithin,
  redactDiffText,
  sameLocalPath,
  type BoundedProcessResult,
  type BoundedText,
  type UntrackedRead,
} from "./types.js";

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

export function localWorktreePath(executionId: string): string {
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

export async function verifyLocalWorktree(repoRoot: string, worktreePath: string): Promise<void> {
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

export async function readLocalWorktreeGitOutputs(worktreePath: string): Promise<{
  patch: BoundedText;
  stat: BoundedText;
  status: BoundedText;
}> {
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
  const patch: BoundedText = {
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
  const stat: BoundedText = {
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
  const status: BoundedText = {
    text: gitStatus.text,
    bytes: gitStatus.bytes,
    truncated: gitStatus.truncated,
  };

  return { patch, stat, status };
}

export function readLocalUntrackedFile(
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
