import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import type { HostRow } from "./db.js";
import { env } from "./env.js";
import { resolveGatewayCodexBinary } from "./codexTerminalPrereq.js";
import { prepareWindowsSpawn } from "./providers/windowsShim.js";
import { runRemoteAsync } from "./rpc/host-connection.js";
import { quote, remoteCommand, sshArgs } from "./rpc/ssh.js";
import { wrapRemoteShellCommand } from "./rpc/remotePathBootstrap.js";
import type { DelegationWriteSandbox } from "./delegationWritePolicy.js";
import type { ActiveWorker } from "./delegationWorkerActivity.js";
import { fail } from "./delegationWorkerError.js";
import {
  readRemoteWorkerWorktreeEvidence,
  readWorkerWorktreeEvidence,
  removeRemoteWorkerWorktree,
  removeWorkerWorktree,
  type WorkerWorktreeEvidence,
} from "./delegationWorktree.js";

export const WORKER_ROOT_NAME = "delegation-workers";
export const WORKER_STDOUT = "stdout.log";
export const WORKER_STDERR = "stderr.log";
export const WORKER_RESULT = "result.md";
export const SUMMARY_MAX_LINES = 30;
export const SUMMARY_MAX_BYTES = 4 * 1024;
export const LOG_READ_MAX_BYTES = 64 * 1024;
export const LOG_READ_DEFAULT_BYTES = 16 * 1024;
export const LOG_TOTAL_MAX_BYTES = 2 * 1024 * 1024;
export const TOKENS_TAIL_BYTES = 64 * 1024;

export function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let slice = value.slice(0, maxBytes);
  while (Buffer.byteLength(slice, "utf8") > maxBytes) slice = slice.slice(0, -1);
  return `${slice}\n[truncated]`;
}

export function boundedSummary(value: string): { summary: string; truncated: boolean } {
  const normalized = value.replace(/\r\n/g, "\n").trimEnd();
  const lines = normalized.split("\n").slice(0, SUMMARY_MAX_LINES).join("\n");
  const summary = boundedText(lines, SUMMARY_MAX_BYTES);
  return { summary, truncated: summary !== normalized };
}

export function readBoundedFile(filePath: string, maxBytes: number): string | null {
  try {
    const size = fs.statSync(filePath).size;
    if (size <= maxBytes) return fs.readFileSync(filePath, "utf8");
    const fd = fs.openSync(filePath, "r");
    try {
      const start = Math.max(0, size - maxBytes);
      fs.readSync(fd, Buffer.alloc(0), 0, 0, 0);
      const buffer = Buffer.alloc(maxBytes);
      fs.readSync(fd, buffer, 0, maxBytes, start);
      return buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function parseTokensUsed(filePath: string): number | null {
  const tail = readBoundedFile(filePath, TOKENS_TAIL_BYTES);
  if (!tail) return null;
  const matches = [...tail.matchAll(/tokens used\s*[:：]?\s*([\d,]+)/gi)];
  if (matches.length === 0) return null;
  const value = Number(matches.at(-1)?.[1]?.replaceAll(",", "") ?? "");
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

export function remoteWorkerDir(executionId: string): string {
  return `/tmp/aiaw-codex-worker-${executionId}`;
}

export async function collectWorkerWorktreeEvidence(
  worker: ActiveWorker,
): Promise<WorkerWorktreeEvidence | null> {
  if (!worker.worktree) return null;
  try {
    return worker.host.config.kind === "ssh"
      ? await readRemoteWorkerWorktreeEvidence(
          worker.host.config,
          worker.worktree.worktreePath,
        )
      : readWorkerWorktreeEvidence(worker.worktree.worktreePath);
  } catch (error) {
    process.stderr.write(
      `[worker] worktree_evidence_failed execution=${worker.executionId} message=${boundedText(
        (error as Error).message,
        300,
      )}\n`,
    );
    return null;
  }
}

export function cleanupWorkerWorktree(worker: ActiveWorker): void {
  if (!worker.worktree) return;
  if (worker.host.config.kind === "ssh") {
    void removeRemoteWorkerWorktree({
      config: worker.host.config,
      repoRoot: worker.repoRoot,
      worktreePath: worker.worktree.worktreePath,
      branch: worker.worktree.branch,
    });
    return;
  }
  removeWorkerWorktree({
    repoRoot: worker.repoRoot,
    worktreePath: worker.worktree.worktreePath,
    branch: worker.worktree.branch,
  });
}

function workerCommand(
  host: HostRow,
  cwd: string,
  resultPath: string,
  sandbox: DelegationWriteSandbox,
  executable?: { command: string; argsPrefix: string[] },
): { command: string; args: string[] } {
  const binary =
    host.config.kind === "local"
      ? resolveGatewayCodexBinary(host.config.codexBin || env.codexBin) ||
        host.config.codexBin ||
        env.codexBin
      : host.config.codexBin || "codex";
  return {
    command: executable?.command ?? binary,
    args: [
      ...(executable?.argsPrefix ?? []),
      "exec",
      "-C",
      cwd,
      "-s",
      sandbox,
      "--skip-git-repo-check",
      "--color",
      "never",
      "-o",
      resultPath,
    ],
  };
}

export function spawnWorker(
  host: HostRow,
  cwd: string,
  worker: ActiveWorker,
): ChildProcessWithoutNullStreams {
  const resultPath =
    host.config.kind === "ssh"
      ? `${worker.remoteDir}/${WORKER_RESULT}`
      : worker.resultPath;
  const launch = workerCommand(
    host,
    cwd,
    resultPath,
    worker.writePolicy.sandbox,
    worker.executable ?? undefined,
  );
  const stdout = fs.openSync(worker.stdoutPath, "a", 0o600);
  const stderr = fs.openSync(worker.stderrPath, "a", 0o600);
  try {
    if (host.config.kind === "ssh") {
      const pidPath = worker.remotePidPath;
      if (!pidPath) throw new Error("remote worker pid path is missing");
      const remote = wrapRemoteShellCommand(remoteCommand(host.config, [
        "sh",
        "-c",
        'echo $$ > "$1"; shift; exec "$@"',
        "sh",
        pidPath,
        launch.command,
        ...launch.args,
      ]));
      return spawn(
        "ssh",
        [...sshArgs(host.config), remote],
        {
          stdio: ["pipe", stdout, stderr],
          // The ssh client inherits the Gateway process environment; the remote
          // command's environment is the SSH login shell, not this object.
          env: process.env,
          windowsHide: true,
        },
      ) as ChildProcessWithoutNullStreams;
    }
    const spec = prepareWindowsSpawn(launch.command, launch.args);
    return spawn(
      spec.command,
      spec.args,
      {
        cwd,
        stdio: ["pipe", stdout, stderr],
        env: workerEnv(host),
        detached: process.platform !== "win32",
        shell: spec.shell,
        windowsHide: true,
      },
    ) as ChildProcessWithoutNullStreams;
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
  }
}

/**
 * The Gateway process owns secrets and session state. A worker only receives
 * the OS/CLI variables it needs to locate its own binary and credentials.
 */
function workerEnv(host: HostRow): NodeJS.ProcessEnv {
  const keys = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    "OPENAI_API_KEY",
  ];
  const result: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) result[key] = value;
  }
  if (host.config.codexHome) result.CODEX_HOME = host.config.codexHome;
  return result;
}

function killLocalWorkerTree(worker: ActiveWorker, force = false): void {
  const pid = worker.child?.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      worker.child?.kill();
    } catch {
      /* taskkill below still targets the tree */
    }
    try {
      spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      }).on("error", () => {
        /* the exit handler or shutdown completion settles the row */
      });
    } catch {
      /* the exit handler or shutdown completion settles the row */
    }
    return;
  }
  try {
    process.kill(-pid, force ? "SIGKILL" : "SIGTERM");
  } catch {
    try {
      worker.child?.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {
      /* the exit handler settles the row */
    }
  }
}

async function killRemoteWorker(worker: ActiveWorker, force = false): Promise<void> {
  if (!worker.remotePidPath) return;
  const signal = force ? "KILL" : "TERM";
  await runRemoteAsync(
    worker.host.config,
    [
      "sh",
      "-c",
      `pid=$(cat ${quote(worker.remotePidPath)} 2>/dev/null || true); ` +
        `if [ -n "$pid" ]; then ` +
        `kill -${signal} -"$pid" 2>/dev/null || true; ` +
        `pkill -${signal} -P "$pid" 2>/dev/null || true; ` +
        `kill -${signal} "$pid" 2>/dev/null || true; fi`,
    ],
    5_000,
  ).catch(() => undefined);
}

export function terminateWorker(worker: ActiveWorker, force = false): void {
  if (worker.host.config.kind === "ssh") {
    void killRemoteWorker(worker, force);
    try {
      worker.child?.kill();
    } catch {
      /* the exit handler settles the row */
    }
    return;
  }
  killLocalWorkerTree(worker, force);
}

export async function secureRemoteDir(
  host: HostRow,
  remoteDir: string,
): Promise<void> {
  const result = await runRemoteAsync(
    host.config,
    ["sh", "-c", `test ! -e ${quote(remoteDir)} || exit 3; mkdir -m 0700 ${quote(remoteDir)}`],
    10_000,
  );
  if (!result.ok) {
    fail(502, "worker_log_isolation_failed", "could not create the remote worker directory");
  }
}

export async function fetchRemoteResult(
  host: HostRow,
  remotePath: string,
): Promise<string | null> {
  const result = await runRemoteAsync(host.config, ["cat", remotePath], 10_000);
  return result.ok ? result.stdout : null;
}

export async function removeRemoteDir(
  host: HostRow,
  remoteDir: string,
): Promise<void> {
  await runRemoteAsync(
    host.config,
    ["sh", "-c", `rm -rf ${quote(remoteDir)}`],
    10_000,
  ).catch(() => undefined);
}
