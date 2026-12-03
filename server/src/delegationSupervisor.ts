import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "./db.js";
import {
  getDelegation,
  getDelegationDispatchIntent,
  getHost,
  getWorkspace,
  listDelegationQueueExecutionStatuses,
  listDelegations,
} from "./db.js";
import { env, ensureDataDir } from "./env.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope } from "./hostPathScope.js";
import { sameHostPath, verifyScopedHostRealPath } from "./hostPathRealPath.js";
import { resolveGatewayCodexBinary } from "./codexTerminalPrereq.js";
import { runRemoteAsync } from "./rpc/host-connection.js";
import { quote, remoteCommand, sshArgs } from "./rpc/ssh.js";
import type { DelegationPlan } from "./contracts.js";
import {
  boundRuntimeResult,
  canTransitionRuntime,
  redactRuntimeSecrets,
  isTerminalRuntimeState,
  type DelegationRuntimeResult,
  type DelegationRuntimeState,
} from "./delegationRuntime.js";
import { redactAbsolutePaths } from "./probe.js";
import {
  CODEX_WORKER_ADAPTER_VERSION,
  getCodexWorkerRun,
  getLatestCodexWorkerRun,
  listCodexWorkerRuns,
  reserveCodexWorkerRun,
  transitionCodexWorkerRun,
  type CodexWorkerRun,
} from "./delegationWorkerStore.js";
import { renderWorkerResult, WORKER_RESULT_VERSION } from "./delegationWorkerResult.js";
import { scheduleDelegationWorkers } from "./delegationWorkerSchedule.js";
import { injectSessionText } from "./sessionInjection.js";
import {
  describeDelegationWritePolicy,
  resolveDelegationWritePolicy,
  type DelegationWritePolicy,
  type DelegationWritePolicyDescriptor,
  type DelegationWriteSandbox,
} from "./delegationWritePolicy.js";
import {
  createWorkerWorktree,
  createRemoteWorkerWorktree,
  readRemoteWorkerWorktreeEvidence,
  readWorkerWorktreeEvidence,
  removeRemoteWorkerWorktree,
  removeWorkerWorktree,
  type WorkerWorktreeEvidence,
  type WorkerWorktreeInfo,
} from "./delegationWorktree.js";

const WORKER_ROOT_NAME = "delegation-workers";
const WORKER_STDOUT = "stdout.log";
const WORKER_STDERR = "stderr.log";
const WORKER_RESULT = "result.md";
const SUMMARY_MAX_LINES = 30;
const SUMMARY_MAX_BYTES = 4 * 1024;
const LOG_READ_MAX_BYTES = 64 * 1024;
const LOG_READ_DEFAULT_BYTES = 16 * 1024;
const LOG_TOTAL_MAX_BYTES = 2 * 1024 * 1024;
const TOKENS_TAIL_BYTES = 64 * 1024;
const SUPERVISOR_STOP_TIMEOUT_MS = 3_000;
const CONTINUOUS_TICK_MS = 2_000;
const CONTINUOUS_MAX_RUNS_DEFAULT = 8;
const CONTINUOUS_MAX_RUNS_LIMIT = 50;
const CONTINUOUS_LAST_ERROR_MAX_BYTES = 1_000;
const WORKER_EXECUTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type CodexWorkerMode = "semi-auto" | "continuous";

export interface CodexWorkerMeta {
  adapter: "codex-exec-worker-v1";
  mode: CodexWorkerMode;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  tokensUsed: number | null;
  summaryTruncated: boolean;
  logBytes: { stdout: number; stderr: number; result: number };
  worktree?: {
    branch: string;
    baseBranch: string;
    baseCommit: string;
    changedFiles: string[];
    diffStat: string;
  } | null;
  writePolicy?: DelegationWritePolicyDescriptor | null;
  readonlyFallback?: boolean;
  startedAt: number;
  endedAt: number | null;
}

export interface CodexWorkerSnapshot {
  execution: CodexWorkerRun;
  worker: CodexWorkerMeta | null;
}

export class DelegationWorkerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWorkerError";
  }
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationWorkerError(status, code, message);
}

interface ActiveWorker {
  child: ChildProcessWithoutNullStreams | null;
  userId: string;
  executionId: string;
  delegationId: string;
  workspaceId: string;
  stdoutPath: string;
  stderrPath: string;
  resultPath: string;
  remoteDir: string | null;
  remotePidPath: string | null;
  host: HostRow;
  repoRoot: string;
  worktree: WorkerWorktreeInfo | null;
  writePolicy: DelegationWritePolicy;
  readonlyFallback: boolean;
  sourceHostId: string | null;
  sourceSessionId: string | null;
  startedAt: number;
  startedTokens: number;
  mode: CodexWorkerMode;
  executable: { command: string; argsPrefix: string[] } | null;
  prompting: boolean;
  cancelEpoch: number;
  settled: boolean;
  settleRetries: number;
  reinjected: boolean;
  timeout: NodeJS.Timeout | null;
}

interface ContinuousController {
  userId: string;
  maxWorkers: number;
  maxRuns: number;
  runsStarted: number;
  maxTokens: number;
  maxWallMs: number;
  startedAt: number;
  paused: boolean;
  lastError: string | null;
  timer: NodeJS.Timeout | null;
}

const active = new Map<string, ActiveWorker>();
const continuous = new Map<string, ContinuousController>();
let stopping = false;

function strictInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    fail(
      400,
      "validation_failed",
      `${field} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return value;
}

function workerRoot(): string {
  ensureDataDir();
  const root = path.join(env.dataDir, WORKER_ROOT_NAME);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

function workerDir(executionId: string): string {
  const root = workerRoot();
  if (!WORKER_EXECUTION_ID.test(executionId)) {
    throw new Error("invalid worker execution id");
  }
  const target = path.resolve(root, executionId);
  if (path.dirname(target) !== path.resolve(root)) {
    throw new Error("worker directory escaped its root");
  }
  try {
    const existing = fs.lstatSync(target);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error("worker directory is not a private directory");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    fs.mkdirSync(target, { mode: 0o700 });
  }
  return target;
}

function boundedText(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  let slice = value.slice(0, maxBytes);
  while (Buffer.byteLength(slice, "utf8") > maxBytes) slice = slice.slice(0, -1);
  return `${slice}\n[truncated]`;
}

function boundedSummary(value: string): { summary: string; truncated: boolean } {
  const normalized = value.replace(/\r\n/g, "\n").trimEnd();
  const lines = normalized.split("\n").slice(0, SUMMARY_MAX_LINES).join("\n");
  const summary = boundedText(lines, SUMMARY_MAX_BYTES);
  return { summary, truncated: summary !== normalized };
}

function readBoundedFile(filePath: string, maxBytes: number): string | null {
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

function parseTokensUsed(filePath: string): number | null {
  const tail = readBoundedFile(filePath, TOKENS_TAIL_BYTES);
  if (!tail) return null;
  const matches = [...tail.matchAll(/tokens used\s*[:：]?\s*([\d,]+)/gi)];
  if (matches.length === 0) return null;
  const value = Number(matches.at(-1)?.[1]?.replaceAll(",", "") ?? "");
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parseWorkerMeta(run: CodexWorkerRun): CodexWorkerMeta | null {
  const worker = (run.result as unknown as { worker?: unknown } | null)?.worker;
  if (!worker || typeof worker !== "object") return null;
  const record = worker as Record<string, unknown>;
  const logBytes = record.logBytes as Record<string, unknown> | undefined;
  const worktreeRecord = record.worktree as Record<string, unknown> | undefined;
  const writePolicyRecord = record.writePolicy as Record<string, unknown> | undefined;
  return {
    adapter: "codex-exec-worker-v1",
    mode: record.mode === "continuous" ? "continuous" : "semi-auto",
    pid: typeof record.pid === "number" ? record.pid : null,
    exitCode: typeof record.exitCode === "number" ? record.exitCode : null,
    signal: typeof record.signal === "string" ? record.signal : null,
    tokensUsed:
      typeof record.tokensUsed === "number" && Number.isFinite(record.tokensUsed)
        ? record.tokensUsed
        : null,
    summaryTruncated: record.summaryTruncated === true,
    logBytes: {
      stdout: Number(logBytes?.stdout ?? 0),
      stderr: Number(logBytes?.stderr ?? 0),
      result: Number(logBytes?.result ?? 0),
    },
    worktree:
      worktreeRecord &&
      typeof worktreeRecord.branch === "string" &&
      typeof worktreeRecord.baseBranch === "string" &&
      typeof worktreeRecord.baseCommit === "string"
        ? {
            branch: worktreeRecord.branch,
            baseBranch: worktreeRecord.baseBranch,
            baseCommit: worktreeRecord.baseCommit,
            changedFiles: Array.isArray(worktreeRecord.changedFiles)
              ? worktreeRecord.changedFiles.filter(
                  (entry): entry is string => typeof entry === "string",
                )
              : [],
            diffStat: String(worktreeRecord.diffStat ?? ""),
          }
        : null,
    writePolicy:
      writePolicyRecord &&
      (writePolicyRecord.permission === "readonly" ||
        writePolicyRecord.permission === "workspace" ||
        writePolicyRecord.permission === "full") &&
      (writePolicyRecord.sandbox === "workspace-write" ||
        writePolicyRecord.sandbox === "read-only") &&
      typeof writePolicyRecord.worktreeRequired === "boolean" &&
      typeof writePolicyRecord.writable === "boolean"
        ? {
            permission: writePolicyRecord.permission,
            sandbox: writePolicyRecord.sandbox,
            worktreeRequired: writePolicyRecord.worktreeRequired,
            writable: writePolicyRecord.writable,
          }
        : null,
    readonlyFallback: record.readonlyFallback === true,
    startedAt: Number(record.startedAt ?? run.startedAt ?? 0),
    endedAt:
      typeof record.endedAt === "number" ? record.endedAt : run.endedAt,
  };
}

export function codexWorkerSnapshot(run: CodexWorkerRun | null): CodexWorkerSnapshot | null {
  return run ? { execution: run, worker: parseWorkerMeta(run) } : null;
}

function fileSize(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function workerResult(
  worker: ActiveWorker,
  exitCode: number | null,
  signal: string | null,
  resultText: string | null,
  state: DelegationRuntimeState,
  worktreeEvidence: WorkerWorktreeEvidence | null,
): DelegationRuntimeResult {
  const summary = resultText ? boundedSummary(resultText) : null;
  const tokensUsed =
    parseTokensUsed(worker.stdoutPath) ?? parseTokensUsed(worker.stderrPath);
  const endedAt = Date.now();
  const bounded = boundRuntimeResult(
    {
      summary: summary?.summary ?? null,
      changedFiles: worktreeEvidence?.changedFiles ?? [],
      artifactRefs: [`worker:${worker.executionId}`],
      errorCode:
        state === "succeeded"
          ? null
          : state === "canceled"
            ? "worker_canceled"
            : state === "outcome_unknown"
              ? "operation_outcome_unknown"
              : "worker_process_failed",
      error:
        state === "succeeded"
          ? null
          : state === "canceled"
            ? "Worker was canceled"
            : state === "outcome_unknown"
              ? "Worker did not settle before Gateway shutdown"
              : `codex exec worker exited (${
                  signal ? `signal ${signal}` : `code ${exitCode ?? "unknown"}`
                })`,
    },
    endedAt,
  );
  return {
    ...bounded,
    worker: {
      adapter: "codex-exec-worker-v1",
      mode: worker.mode,
      pid: worker.child?.pid ?? null,
      exitCode,
      signal,
      tokensUsed,
      summaryTruncated: summary?.truncated ?? false,
      logBytes: {
        stdout: fileSize(worker.stdoutPath),
        stderr: fileSize(worker.stderrPath),
        result: fileSize(worker.resultPath),
      },
      worktree: worker.worktree
        ? {
            branch: worker.worktree.branch,
            baseBranch: worker.worktree.baseBranch,
            baseCommit: worker.worktree.baseCommit,
            changedFiles: worktreeEvidence?.changedFiles ?? [],
            diffStat: worktreeEvidence?.diffStat ?? "",
          }
        : null,
      writePolicy: describeDelegationWritePolicy(worker.writePolicy),
      readonlyFallback: worker.readonlyFallback,
      startedAt: worker.startedAt,
      endedAt,
    },
  } as DelegationRuntimeResult;
}

function remoteWorkerDir(executionId: string): string {
  return `/tmp/aiaw-codex-worker-${executionId}`;
}

async function collectWorkerWorktreeEvidence(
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

function cleanupWorkerWorktree(worker: ActiveWorker): void {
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

function spawnWorker(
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
      const remote = remoteCommand(host.config, [
        "sh",
        "-c",
        'echo $$ > "$1"; shift; exec "$@"',
        "sh",
        pidPath,
        launch.command,
        ...launch.args,
      ]);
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
    return spawn(
      launch.command,
      launch.args,
      {
        cwd,
        stdio: ["pipe", stdout, stderr],
        env: workerEnv(host),
        detached: process.platform !== "win32",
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
        /* the exit handler or shutdown finalize settles the row */
      });
    } catch {
      /* the exit handler or shutdown finalize settles the row */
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

function terminateWorker(worker: ActiveWorker, force = false): void {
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

async function secureRemoteDir(host: HostRow, remoteDir: string): Promise<void> {
  const result = await runRemoteAsync(
    host.config,
    ["sh", "-c", `test ! -e ${quote(remoteDir)} || exit 3; mkdir -m 0700 ${quote(remoteDir)}`],
    10_000,
  );
  if (!result.ok) {
    fail(502, "worker_log_isolation_failed", "could not create the remote worker directory");
  }
}

async function fetchRemoteResult(host: HostRow, remotePath: string): Promise<string | null> {
  const result = await runRemoteAsync(host.config, ["cat", remotePath], 10_000);
  return result.ok ? result.stdout : null;
}

async function removeRemoteDir(host: HostRow, remoteDir: string): Promise<void> {
  await runRemoteAsync(
    host.config,
    ["sh", "-c", `rm -rf ${quote(remoteDir)}`],
    10_000,
  ).catch(() => undefined);
}

function writeWorkerResultDocument(
  worker: ActiveWorker,
  document: Parameters<typeof renderWorkerResult>[0],
): void {
  const text = renderWorkerResult(document);
  try {
    const existing = fs.lstatSync(worker.resultPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("worker result path is not a private file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${worker.resultPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, text, { mode: 0o600 });
  fs.renameSync(temporary, worker.resultPath);
}

async function finalizeWorker(
  worker: ActiveWorker,
  exitCode: number | null,
  signal: string | null,
  resultText: string | null,
  forcedState?: "canceled" | "outcome_unknown",
): Promise<void> {
  if (worker.settled) return;
  if (worker.timeout) {
    clearTimeout(worker.timeout);
    worker.timeout = null;
  }
  const endedAt = Date.now();
  const nextState =
    forcedState ??
    (worker.cancelEpoch > 0
      ? "canceled"
      : exitCode === 0 && signal === null
        ? "succeeded"
        : "failed");
  const failureReason =
    nextState === "succeeded"
      ? null
      : nextState === "canceled"
        ? "Worker was canceled"
        : nextState === "outcome_unknown"
          ? "Worker did not settle before Gateway shutdown"
          : `codex exec worker exited (${
              signal ? `signal ${signal}` : `code ${exitCode ?? "unknown"}`
            })`;
  const summary = resultText ? boundedSummary(resultText).summary : "";
  // Shutdown must not wait on a dead Host. The row is already outcome_unknown,
  // so bounded metadata without changed files is the honest result.
  const worktreeEvidence =
    forcedState === "outcome_unknown"
      ? null
      : await collectWorkerWorktreeEvidence(worker);
  try {
    writeWorkerResultDocument(worker, {
      version: WORKER_RESULT_VERSION,
      status: nextState,
      changedFiles: worktreeEvidence?.changedFiles ?? [],
      commands: ["codex exec"],
      tests: [],
      failureReason,
      tokensUsed: parseTokensUsed(worker.stdoutPath),
      summary: summary || null,
    });
  } catch (error) {
    process.stderr.write(
      `[worker] result_write_failed execution=${worker.executionId} message=${boundedText(
        (error as Error).message,
        200,
      )}\n`,
    );
  }

  let settled = false;
  for (let attempt = 0; attempt < 3 && !settled; attempt += 1) {
    const run = getCodexWorkerRun(worker.userId, worker.executionId);
    if (!run) {
      process.stderr.write(
        `[worker] settle_missing execution=${worker.executionId}\n`,
      );
      settled = true;
      break;
    }
    if (isTerminalRuntimeState(run.state)) {
      settled = true;
      break;
    }
    const target = canTransitionRuntime(run.state, nextState)
      ? nextState
      : canTransitionRuntime(run.state, "failed")
        ? "failed"
        : null;
    if (!target) break;
    const transitioned = transitionCodexWorkerRun({
      userId: worker.userId,
      executionId: worker.executionId,
      expectedRevision: run.revision,
      expectedStates: [run.state],
      nextState: target,
      patch: {
        endedAt,
        result: workerResult(
          worker,
          exitCode,
          signal,
          resultText,
          target,
          worktreeEvidence,
        ),
        errorCode:
          target === "succeeded"
            ? null
            : target === "canceled"
              ? "worker_canceled"
              : target === "outcome_unknown"
                ? "operation_outcome_unknown"
                : "worker_process_failed",
        error: failureReason,
      },
    });
    settled = Boolean(transitioned);
  }
  if (!settled) {
    if (worker.settleRetries < 3) {
      worker.settleRetries += 1;
      const retry = setTimeout(
        () => void finalizeWorker(worker, exitCode, signal, resultText, forcedState),
        250 * worker.settleRetries,
      );
      retry.unref?.();
      return;
    }
    process.stderr.write(
      `[worker] settle_rejected execution=${worker.executionId} cancelEpoch=${worker.cancelEpoch} next=${nextState}\n`,
    );
  }
  worker.settled = true;
  active.delete(worker.executionId);
  if (
    settled &&
    worker.mode === "continuous" &&
    nextState === "succeeded" &&
    !worker.reinjected &&
    summary &&
    worker.sourceHostId &&
    worker.sourceSessionId
  ) {
    worker.reinjected = true;
    void injectSessionText(
      worker.userId,
      worker.sourceHostId,
      worker.sourceSessionId,
      summary,
    ).catch((error) => {
      const controller = continuous.get(worker.userId);
      if (controller) {
        controller.paused = true;
        controller.lastError = `automatic summary return failed: ${
          error instanceof Error ? error.message : "unknown error"
        }`;
      }
    });
  }
  if (worker.remoteDir && worker.host.config.kind === "ssh") {
    void removeRemoteDir(worker.host, worker.remoteDir);
  }
  if (worker.mode === "continuous") {
    if (nextState !== "succeeded") {
      const controller = continuous.get(worker.userId);
      if (controller) {
        controller.paused = true;
        controller.lastError = "continuous worker failed";
      }
    }
    void tickContinuous(worker.userId);
  }
}

export interface StartCodexWorkerOptions {
  taskPrompt: string;
  mode?: CodexWorkerMode;
  workerExecutable?: { command: string; argsPrefix: string[] };
}

export async function startCodexWorker(
  userId: string,
  delegationId: string,
  options: StartCodexWorkerOptions,
): Promise<CodexWorkerSnapshot> {
  if (stopping) fail(409, "supervisor_stopping", "Gateway supervisor is shutting down");
  const delegation = getDelegation(userId, delegationId);
  if (!delegation) fail(404, "not_found", "delegation plan not found");
  if (delegation.targetProviderId !== "codex") {
    fail(409, "provider_adapter_unsupported", "Codex Worker currently supports Codex only");
  }
  if (delegation.permission === "readonly") {
    fail(409, "readonly_worker_blocked", "readonly delegation cannot run a writable Codex Worker");
  }
  const intent = getDelegationDispatchIntent(userId, delegationId);
  if (!intent || intent.status !== "confirmed") {
    fail(409, "dispatch_confirmation_required", "confirm the delegation dispatch intent first");
  }
  const host = getHost(userId, delegation.targetHostId);
  if (!host) fail(404, "not_found", "target Host not found");
  if (isHostDisabled(host.config)) fail(409, "host_disabled", "target Host is disabled");
  const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
  if (!workspace || workspace.hostId !== host.id) {
    fail(409, "workspace_identity_changed", "target Workspace is missing or moved");
  }
  const scope = verifiedWorkspaceScope(userId, host, workspace.id);
  if (!scope.root) fail(409, "path_unverified", "target Workspace has no verified root");
  if (!sameHostPath(scope.root, delegation.targetWorkspaceRoot, scope.semantics)) {
    fail(
      409,
      "workspace_root_changed",
      "Workspace root no longer matches the delegation's verified root",
    );
  }
  if (!workspace.branch) {
    fail(409, "worktree_identity_missing", "target Workspace has no registered branch");
  }
  const taskPrompt = options.taskPrompt.trim();
  if (!taskPrompt || taskPrompt.length > 32_768) {
    fail(400, "validation_failed", "taskPrompt must be non-empty and at most 32768 characters");
  }
  const verifiedRoot = await verifyScopedHostRealPath(host.config, scope, scope.root);
  const executionId = crypto.randomUUID();
  const reserved = reserveCodexWorkerRun({
    executionId,
    userId,
    delegationId,
  });
  if (!reserved) {
    fail(409, "runtime_capacity_exceeded", "no runtime slot or delegation already has a run");
  }
  let dir: string;
  let stdoutPath: string;
  let stderrPath: string;
  let resultPath: string;
  let remoteDir: string | null;
  let remotePidPath: string | null;
  try {
    dir = workerDir(executionId);
    stdoutPath = path.join(dir, WORKER_STDOUT);
    stderrPath = path.join(dir, WORKER_STDERR);
    resultPath = path.join(dir, WORKER_RESULT);
    remoteDir = host.config.kind === "ssh" ? remoteWorkerDir(executionId) : null;
    remotePidPath = remoteDir ? `${remoteDir}/worker.pid` : null;
    if (remoteDir) await secureRemoteDir(host, remoteDir);
  } catch (error) {
    transitionCodexWorkerRun({
      userId,
      executionId,
      expectedRevision: reserved.revision,
      expectedStates: ["queued"],
      nextState: "failed",
      patch: {
        endedAt: Date.now(),
        errorCode: "worker_setup_failed",
        error: boundedText((error as Error).message, 2_000),
      },
    });
    fail(502, "worker_setup_failed", "could not prepare the worker directory");
  }
  const now = Date.now();
  const dispatching = transitionCodexWorkerRun({
    userId,
    executionId,
    expectedRevision: reserved.revision,
    expectedStates: ["queued"],
    nextState: "dispatching",
    patch: { startedAt: now },
  });
  if (!dispatching) {
    if (remoteDir) void removeRemoteDir(host, remoteDir);
    fail(409, "runtime_state_changed", "worker reservation changed before dispatch");
  }
  let worktree: WorkerWorktreeInfo | null = null;
  if (workspace.kind === "checkout") {
    try {
      worktree =
        host.config.kind === "local"
          ? createWorkerWorktree({
              repoRoot: verifiedRoot,
              delegationId,
              executionId,
              baseBranch: workspace.branch,
            })
          : host.config.kind === "ssh"
            ? await createRemoteWorkerWorktree({
                config: host.config,
                repoRoot: verifiedRoot,
                delegationId,
                executionId,
                baseBranch: workspace.branch,
                homePath: scope.semantics.homePath,
              })
            : null;
    } catch (error) {
      process.stderr.write(
        `[worker] worktree_fallback execution=${executionId} message=${boundedText(
          (error as Error).message,
          300,
        )}\n`,
      );
    }
  }
  const writePolicy = resolveDelegationWritePolicy({
    permission: delegation.permission,
    hostKind: host.config.kind,
    workspaceKind: workspace.kind,
    hasWorktree: worktree !== null,
  });
  const worker: ActiveWorker = {
    child: null,
    userId,
    executionId,
    delegationId,
    workspaceId: workspace.id,
    stdoutPath,
    stderrPath,
    resultPath,
    remoteDir,
    remotePidPath,
    host,
    repoRoot: verifiedRoot,
    worktree,
    writePolicy,
    readonlyFallback: writePolicy.fallback,
    sourceHostId: delegation.sourceHostId,
    sourceSessionId: delegation.sourceSessionId,
    startedAt: now,
    startedTokens: 0,
    mode: options.mode === "continuous" ? "continuous" : "semi-auto",
    executable:
      options.workerExecutable &&
      options.workerExecutable.command.trim() &&
      options.workerExecutable.argsPrefix.length <= 8 &&
      options.workerExecutable.argsPrefix.every(
        (entry) => typeof entry === "string" && entry.length <= 2_048,
      )
        ? {
            command: options.workerExecutable.command,
            argsPrefix: options.workerExecutable.argsPrefix,
          }
        : null,
    prompting: true,
    cancelEpoch: 0,
    settled: false,
    settleRetries: 0,
    reinjected: false,
    timeout: null,
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnWorker(
      host,
      worktree?.worktreePath ?? verifiedRoot,
      worker,
    );
  } catch (error) {
    const failed = transitionCodexWorkerRun({
      userId,
      executionId,
      expectedRevision: dispatching.revision,
      expectedStates: ["dispatching"],
      nextState: "failed",
      patch: {
        endedAt: Date.now(),
        errorCode: "worker_spawn_failed",
        error: boundedText((error as Error).message, 2_000),
      },
    });
    if (remoteDir) void removeRemoteDir(host, remoteDir);
    cleanupWorkerWorktree(worker);
    fail(
      502,
      "worker_spawn_failed",
      `could not start codex exec: ${(error as Error).message}`,
    );
  }
  worker.child = child;
  active.set(executionId, worker);
  const running = transitionCodexWorkerRun({
    userId,
    executionId,
    expectedRevision: dispatching.revision,
    expectedStates: ["dispatching"],
    nextState: "running",
    patch: { startedAt: now },
  });
  if (!running) {
    terminateWorker(worker);
    transitionCodexWorkerRun({
      userId,
      executionId,
      expectedRevision: dispatching.revision,
      expectedStates: ["dispatching"],
      nextState: "failed",
      patch: {
        endedAt: Date.now(),
        errorCode: "runtime_state_changed",
        error: "worker could not enter running state",
      },
    });
    active.delete(executionId);
    cleanupWorkerWorktree(worker);
    fail(409, "runtime_state_changed", "worker could not enter running state");
  }
  if (Number.isFinite(delegation.timeoutSeconds) && delegation.timeoutSeconds > 0) {
    worker.timeout = setTimeout(() => {
      try {
        cancelCodexWorker(userId, delegationId, executionId);
      } catch {
        /* exit handler settles the row */
      }
    }, Math.min(delegation.timeoutSeconds, 86_400) * 1_000);
    worker.timeout.unref?.();
  }
  try {
    child.stdin.write(taskPrompt);
    child.stdin.end();
  } catch {
    /* the exit handler settles the worker */
  }
  child.on("error", (error) => {
    worker.prompting = false;
    void finalizeWorker(worker, null, null, null);
  });
  child.on("exit", (exitCode, signal) => {
    void (async () => {
      worker.prompting = false;
      const resultText =
        host.config.kind === "ssh" && remoteDir
          ? await fetchRemoteResult(host, `${remoteDir}/${WORKER_RESULT}`)
          : readBoundedFile(resultPath, SUMMARY_MAX_BYTES * 4);
      await finalizeWorker(worker, exitCode, signal, resultText);
    })();
  });
  return {
    execution: running,
    worker: parseWorkerMeta(running),
  };
}

export function getWorkerSnapshot(
  userId: string,
  delegationId: string,
): CodexWorkerSnapshot | null {
  return codexWorkerSnapshot(getLatestCodexWorkerRun(userId, delegationId));
}

export function getWorkerSnapshotById(
  userId: string,
  executionId: string,
): CodexWorkerSnapshot | null {
  return codexWorkerSnapshot(getCodexWorkerRun(userId, executionId));
}

export function listWorkers(userId: string): CodexWorkerSnapshot[] {
  return listCodexWorkerRuns(userId).map((run) => ({
    execution: run,
    worker: parseWorkerMeta(run),
  }));
}

export function readWorkerLog(
  userId: string,
  delegationId: string,
  executionId: string,
  stream: "stdout" | "stderr" | "result",
  offset = 0,
  limit = LOG_READ_DEFAULT_BYTES,
  tail = false,
): {
  stream: string;
  offset: number;
  bytes: number;
  size: number;
  truncated: boolean;
  text: string;
} {
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  const file =
    stream === "stdout" ? WORKER_STDOUT : stream === "stderr" ? WORKER_STDERR : WORKER_RESULT;
  const filePath = path.join(workerDir(executionId), file);
  const size = fileSize(filePath);
  const boundedLimit = Math.min(
    Math.max(1, Math.trunc(limit) || LOG_READ_DEFAULT_BYTES),
    LOG_READ_MAX_BYTES,
  );
  const cappedSize = Math.min(size, LOG_TOTAL_MAX_BYTES);
  const start = tail
    ? Math.max(0, cappedSize - boundedLimit)
    : Math.min(Math.max(0, Math.trunc(offset) || 0), cappedSize);
  const count = Math.min(boundedLimit, Math.max(0, cappedSize - start));
  if (size === 0 || count <= 0) {
    return {
      stream,
      offset: start,
      bytes: 0,
      size,
      truncated: size > LOG_TOTAL_MAX_BYTES,
      text: "",
    };
  }
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(count);
      const bytes = fs.readSync(fd, buffer, 0, count, start);
      const raw = buffer.toString("utf8", 0, bytes);
      return {
        stream,
        offset: start + bytes,
        bytes,
        size,
        truncated: size > LOG_TOTAL_MAX_BYTES || start + bytes < size,
        text: redactRuntimeSecrets(redactAbsolutePaths(raw) ?? ""),
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    fail(404, "not_found", "worker log is not available");
  }
}

export function cancelCodexWorker(
  userId: string,
  delegationId: string,
  executionId: string,
): CodexWorkerSnapshot {
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  const worker = active.get(executionId);
  if (!worker) {
    if (run.state === "queued") {
      const next = transitionCodexWorkerRun({
        userId,
        executionId,
        expectedRevision: run.revision,
        expectedStates: ["queued"],
        nextState: "canceled",
        patch: {
          endedAt: Date.now(),
          errorCode: "worker_canceled",
          error: "Worker was canceled before dispatch",
        },
      });
      return codexWorkerSnapshot(next ?? getCodexWorkerRun(userId, executionId))!;
    }
    if (run.state === "dispatching" || run.state === "running") {
      const next = transitionCodexWorkerRun({
        userId,
        executionId,
        expectedRevision: run.revision,
        expectedStates: [run.state],
        nextState: "outcome_unknown",
        patch: {
          endedAt: Date.now(),
          errorCode: "operation_outcome_unknown",
          error: "Worker process is no longer observable; it was not replayed",
        },
      });
      return codexWorkerSnapshot(next ?? getCodexWorkerRun(userId, executionId))!;
    }
    return codexWorkerSnapshot(run)!;
  }
  worker.cancelEpoch += 1;
  transitionCodexWorkerRun({
    userId,
    executionId,
    expectedRevision: run.revision,
    expectedStates: ["running", "dispatching"],
    nextState: "cancel_requested",
    patch: { endedAt: null },
  });
  try {
    terminateWorker(worker);
  } catch {
    /* exit handler or shutdown settles the row */
  }
  const snapshot = codexWorkerSnapshot(getCodexWorkerRun(userId, executionId));
  if (!snapshot) fail(404, "not_found", "worker run not found");
  return snapshot;
}

export interface ContinuousOptions {
  enabled: boolean;
  maxWorkers?: number;
  maxRuns?: number;
  maxTokens?: number;
  maxWallMs?: number;
}

export function configureContinuousMode(
  userId: string,
  options: ContinuousOptions,
): {
  userId: string;
  enabled: boolean;
  paused: boolean;
  startedAt: number | null;
  maxWorkers: number | null;
  maxRuns: number | null;
  runsStarted: number;
  maxTokens: number | null;
  maxWallMs: number | null;
  spentTokens: number;
  activeWorkers: number;
  lastError: string | null;
} {
  const current = continuous.get(userId);
  if (!options.enabled) {
    if (current?.timer) clearInterval(current.timer);
    continuous.delete(userId);
    return {
      userId,
      enabled: false,
      paused: false,
      startedAt: null,
      maxWorkers: null,
      maxRuns: null,
      runsStarted: 0,
      maxTokens: null,
      maxWallMs: null,
      spentTokens: spentTokens(userId),
      activeWorkers: activeForUser(userId).length,
      lastError: null,
    };
  }
  const maxWorkers = strictInteger(options.maxWorkers, "maxWorkers", 1, 4, 2);
  const maxRuns = strictInteger(
    options.maxRuns,
    "maxRuns",
    1,
    CONTINUOUS_MAX_RUNS_LIMIT,
    CONTINUOUS_MAX_RUNS_DEFAULT,
  );
  const maxTokens = strictInteger(
    options.maxTokens,
    "maxTokens",
    1_000,
    10_000_000,
    200_000,
  );
  const maxWallMs = strictInteger(
    options.maxWallMs,
    "maxWallMs",
    60_000,
    24 * 3600_000,
    30 * 60_000,
  );
  const controller: ContinuousController = current ?? {
    userId,
    maxWorkers,
    maxRuns,
    runsStarted: 0,
    maxTokens,
    maxWallMs,
    startedAt: Date.now(),
    paused: false,
    lastError: null,
    timer: null,
  };
  controller.maxWorkers = maxWorkers;
  controller.maxRuns = maxRuns;
  controller.maxTokens = maxTokens;
  controller.maxWallMs = maxWallMs;
  controller.paused = false;
  if (!controller.timer) {
    controller.timer = setInterval(() => void tickContinuous(userId), CONTINUOUS_TICK_MS);
  }
  continuous.set(userId, controller);
  return {
    userId,
    ...continuousStatusForUser(userId),
  };
}

function activeForUser(userId: string): ActiveWorker[] {
  return [...active.values()].filter((worker) => worker.userId === userId);
}

function spentTokens(userId: string): number {
  return listCodexWorkerRuns(userId, 200)
    .map((run) => {
      const meta = parseWorkerMeta(run);
      return meta?.tokensUsed ?? 0;
    })
    .reduce((sum, value) => sum + value, 0);
}

export async function tickContinuous(userId: string): Promise<void> {
  const controller = continuous.get(userId);
  if (!controller || controller.paused || stopping) return;
  if (Date.now() - controller.startedAt > controller.maxWallMs) {
    controller.paused = true;
    controller.lastError = "worker time budget exhausted";
    return;
  }
  if (spentTokens(userId) >= controller.maxTokens) {
    controller.paused = true;
    controller.lastError = "worker token budget exhausted";
    return;
  }
  if (controller.runsStarted >= controller.maxRuns) {
    controller.paused = true;
    controller.lastError = "worker run budget exhausted";
    return;
  }
  const running = activeForUser(userId);
  if (running.length >= controller.maxWorkers) return;
  const plans = listDelegations(userId);
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  const confirmed = new Set(
    plans
      .filter(
        (plan) =>
          getDelegationDispatchIntent(userId, plan.id)?.status === "confirmed",
      )
      .map((plan) => plan.id),
  );
  const executions = [...listDelegationQueueExecutionStatuses(userId)].map(
    ([delegationId, status]) => ({ delegationId, status }),
  );
  const candidates = scheduleDelegationWorkers({
    plans,
    executions,
    activeWorkers: running.map((worker) => ({
      delegationId: worker.delegationId,
      hostId: worker.host.id,
      workspaceId: worker.workspaceId,
    })),
    dispatchConfirmedIds: confirmed,
    maxWorkers: controller.maxWorkers,
  });
  for (const candidate of candidates) {
    if (Date.now() - controller.startedAt > controller.maxWallMs) {
      controller.paused = true;
      controller.lastError = "worker time budget exhausted";
      return;
    }
    if (spentTokens(userId) >= controller.maxTokens) {
      controller.paused = true;
      controller.lastError = "worker token budget exhausted";
      return;
    }
    if (controller.runsStarted >= controller.maxRuns) break;
    if (activeForUser(userId).length >= controller.maxWorkers) break;
    if (getLatestCodexWorkerRun(userId, candidate.delegationId)) continue;
    const plan = planById.get(candidate.delegationId);
    if (!plan) continue;
    try {
      await startCodexWorker(userId, plan.id, {
        taskPrompt: plan.taskPrompt,
        mode: "continuous",
      });
      controller.runsStarted += 1;
    } catch (error) {
      controller.lastError = boundedText(
        error instanceof Error
          ? error.message
          : "continuous worker dispatch failed",
        CONTINUOUS_LAST_ERROR_MAX_BYTES,
      );
    }
  }
}

export function continuousStatusForUser(userId: string): {
  enabled: boolean;
  paused: boolean;
  startedAt: number | null;
  maxWorkers: number | null;
  maxRuns: number | null;
  runsStarted: number;
  maxTokens: number | null;
  maxWallMs: number | null;
  spentTokens: number;
  activeWorkers: number;
  lastError: string | null;
} {
  const controller = continuous.get(userId);
  return {
    enabled: Boolean(controller),
    paused: controller?.paused ?? false,
    startedAt: controller?.startedAt ?? null,
    maxWorkers: controller?.maxWorkers ?? null,
    maxRuns: controller?.maxRuns ?? null,
    runsStarted: controller?.runsStarted ?? 0,
    maxTokens: controller?.maxTokens ?? null,
    maxWallMs: controller?.maxWallMs ?? null,
    spentTokens: spentTokens(userId),
    activeWorkers: activeForUser(userId).length,
    lastError: controller?.lastError ?? null,
  };
}

export function activeWorkerDebug(): Array<{
  executionId: string;
  pid: number | null;
  exitCode: number | null;
  signalCode: string | null;
  settled: boolean;
}> {
  return [...active.values()].map((worker) => ({
    executionId: worker.executionId,
    pid: worker.child?.pid ?? null,
    exitCode: worker.child?.exitCode ?? null,
    signalCode: worker.child?.signalCode ?? null,
    settled: worker.settled,
  }));
}

/**
 * Bounded shutdown. Every worker is signaled immediately; rows that do not
 * settle within the budget become outcome_unknown and are never replayed.
 */
export async function stopDelegationSupervisor(
  timeoutMs = SUPERVISOR_STOP_TIMEOUT_MS,
): Promise<void> {
  stopping = true;
  for (const controller of continuous.values()) {
    if (controller.timer) clearInterval(controller.timer);
    controller.timer = null;
  }
  continuous.clear();
  const workers = [...active.values()];
  for (const worker of workers) {
    try {
      terminateWorker(worker);
    } catch {
      /* the row is settled below */
    }
  }
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (active.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }
  for (const worker of [...active.values()]) {
    terminateWorker(worker, true);
    await finalizeWorker(worker, null, null, null, "outcome_unknown");
  }
  active.clear();
}
