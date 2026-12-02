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
  listDelegations,
} from "./db.js";
import { env, ensureDataDir } from "./env.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope } from "./hostPathScope.js";
import { resolveGatewayCodexBinary } from "./codexTerminalPrereq.js";
import { runRemoteAsync } from "./rpc/host-connection.js";
import { quote, sshArgs } from "./rpc/ssh.js";
import type { DelegationPlan } from "./contracts.js";
import {
  canTransitionRuntime,
  type DelegationRuntimeResult,
  type DelegationRuntimeState,
} from "./delegationRuntime.js";
import {
  CODEX_WORKER_ADAPTER_VERSION,
  getCodexWorkerRun,
  getLatestCodexWorkerRun,
  listCodexWorkerRuns,
  reserveCodexWorkerRun,
  transitionCodexWorkerRun,
  type CodexWorkerRun,
} from "./delegationWorkerStore.js";

const WORKER_ROOT_NAME = "delegation-workers";
const WORKER_STDOUT = "stdout.log";
const WORKER_STDERR = "stderr.log";
const WORKER_RESULT = "result.md";
const SUMMARY_MAX_LINES = 30;
const SUMMARY_MAX_BYTES = 4 * 1024;
const LOG_READ_MAX_BYTES = 64 * 1024;
const LOG_READ_DEFAULT_BYTES = 16 * 1024;
const TOKENS_TAIL_BYTES = 64 * 1024;
const SUPERVISOR_STOP_TIMEOUT_MS = 3_000;
const CONTINUOUS_TICK_MS = 2_000;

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
  stdoutPath: string;
  stderrPath: string;
  resultPath: string;
  remoteDir: string | null;
  host: HostRow;
  startedAt: number;
  startedTokens: number;
  mode: CodexWorkerMode;
  executable: { command: string; argsPrefix: string[] } | null;
  prompting: boolean;
  cancelEpoch: number;
  settled: boolean;
}

interface ContinuousController {
  userId: string;
  maxWorkers: number;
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

function workerRoot(): string {
  ensureDataDir();
  const root = path.join(env.dataDir, WORKER_ROOT_NAME);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

function workerDir(executionId: string): string {
  const root = workerRoot();
  const target = path.join(root, executionId);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  if (path.dirname(target) !== root) {
    throw new Error("worker directory escaped its root");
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
): DelegationRuntimeResult {
  const summary = resultText ? boundedSummary(resultText) : null;
  const tokensUsed = parseTokensUsed(worker.stdoutPath);
  const endedAt = Date.now();
  return {
    summary: summary?.summary ?? null,
    changedFiles: [],
    artifactRefs: [`worker:${worker.executionId}`],
    errorCode:
      exitCode === 0 && !signal ? null : "worker_process_failed",
    error:
      exitCode === 0 && !signal
        ? null
        : `codex exec worker exited (${signal ? `signal ${signal}` : `code ${exitCode ?? "unknown"}`})`,
    collectedAt: endedAt,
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
      startedAt: worker.startedAt,
      endedAt,
    },
  } as DelegationRuntimeResult;
}

function remoteWorkerDir(executionId: string): string {
  return `/tmp/aiaw-codex-worker-${executionId}`;
}

function sandboxFor(delegation: { permission: string }): string {
  return delegation.permission === "readonly" ? "read-only" : "workspace-write";
}

function workerCommand(
  host: HostRow,
  delegation: { permission: string },
  cwd: string,
  resultPath: string,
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
      sandboxFor(delegation),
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
  delegation: { permission: string },
  cwd: string,
  worker: ActiveWorker,
): ChildProcessWithoutNullStreams {
  const resultPath =
    host.config.kind === "ssh"
      ? `${worker.remoteDir}/${WORKER_RESULT}`
      : worker.resultPath;
  const launch = workerCommand(
    host,
    delegation,
    cwd,
    resultPath,
    worker.executable ?? undefined,
  );
  const stdout = fs.openSync(worker.stdoutPath, "a", 0o600);
  const stderr = fs.openSync(worker.stderrPath, "a", 0o600);
  try {
    if (host.config.kind === "ssh") {
      const remote = [launch.command, ...launch.args].map(quote).join(" ");
      return spawn(
        "ssh",
        [...sshArgs(host.config), remote],
        {
          stdio: ["pipe", stdout, stderr],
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
        env: process.env,
        windowsHide: true,
      },
    ) as ChildProcessWithoutNullStreams;
  } finally {
    fs.closeSync(stdout);
    fs.closeSync(stderr);
  }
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

function finalizeWorker(
  worker: ActiveWorker,
  exitCode: number | null,
  signal: string | null,
  resultText: string | null,
  forcedState?: "canceled" | "outcome_unknown",
): void {
  if (worker.settled) return;
  worker.settled = true;
  active.delete(worker.executionId);
  const run = getCodexWorkerRun(worker.userId, worker.executionId);
  if (!run) {
    process.stderr.write(
      `[worker] settle_missing execution=${worker.executionId}\n`,
    );
    return;
  }
  const endedAt = Date.now();
  const nextState =
    forcedState ??
    (worker.cancelEpoch > 0
      ? "canceled"
      : exitCode === 0 && signal === null
        ? "succeeded"
        : "failed");
  if (
    resultText &&
    fileSize(worker.resultPath) === 0
  ) {
    try {
      fs.writeFileSync(worker.resultPath, boundedText(resultText, SUMMARY_MAX_BYTES * 4), {
        mode: 0o600,
      });
    } catch {
      /* the summary remains available in the worker result */
    }
  }
  const candidateStates: DelegationRuntimeState[] = [
    "running",
    "dispatching",
    "cancel_requested",
  ];
  const expectedStates = candidateStates.filter((state) =>
    canTransitionRuntime(state, nextState),
  );
  const settled = transitionCodexWorkerRun({
    userId: worker.userId,
    executionId: worker.executionId,
    expectedRevision: run.revision,
    expectedStates,
    nextState,
    patch: {
      endedAt,
      result: workerResult(worker, exitCode, signal, resultText),
      errorCode:
        nextState === "succeeded"
          ? null
          : nextState === "canceled"
            ? "worker_canceled"
            : nextState === "outcome_unknown"
              ? "operation_outcome_unknown"
              : "worker_process_failed",
      error:
        nextState === "succeeded"
          ? null
          : nextState === "canceled"
            ? "Worker was canceled"
            : nextState === "outcome_unknown"
              ? "Worker did not settle before Gateway shutdown"
              : `codex exec worker exited (${signal ? `signal ${signal}` : `code ${exitCode ?? "unknown"}`})`,
    },
  });
  if (!settled) {
    process.stderr.write(
      `[worker] settle_rejected execution=${worker.executionId} state=${run.state} revision=${run.revision} cancelEpoch=${worker.cancelEpoch} next=${nextState}\n`,
    );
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
  if (!workspace.branch) {
    fail(409, "worktree_identity_missing", "target Workspace has no registered branch");
  }
  const taskPrompt = options.taskPrompt.trim();
  if (!taskPrompt || taskPrompt.length > 32_768) {
    fail(400, "validation_failed", "taskPrompt must be non-empty and at most 32768 characters");
  }
  const executionId = crypto.randomUUID();
  const reserved = reserveCodexWorkerRun({
    executionId,
    userId,
    delegationId,
  });
  if (!reserved) {
    fail(409, "runtime_capacity_exceeded", "no runtime slot or delegation already has a run");
  }
  const dir = workerDir(executionId);
  const stdoutPath = path.join(dir, WORKER_STDOUT);
  const stderrPath = path.join(dir, WORKER_STDERR);
  const resultPath = path.join(dir, WORKER_RESULT);
  const remoteDir = host.config.kind === "ssh" ? remoteWorkerDir(executionId) : null;
  if (remoteDir) await secureRemoteDir(host, remoteDir);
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
  const worker: ActiveWorker = {
    child: null,
    userId,
    executionId,
    delegationId,
    stdoutPath,
    stderrPath,
    resultPath,
    remoteDir,
    host,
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
  };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnWorker(host, delegation, scope.root, worker);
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
    child.kill();
    active.delete(executionId);
    fail(409, "runtime_state_changed", "worker could not enter running state");
  }
  try {
    child.stdin.write(taskPrompt);
    child.stdin.end();
  } catch {
    /* the exit handler settles the worker */
  }
  child.on("error", (error) => {
    worker.prompting = false;
    finalizeWorker(worker, null, null, null);
  });
  child.on("exit", (exitCode, signal) => {
    void (async () => {
      worker.prompting = false;
      const resultText =
        host.config.kind === "ssh" && remoteDir
          ? await fetchRemoteResult(host, `${remoteDir}/${WORKER_RESULT}`)
          : readBoundedFile(resultPath, SUMMARY_MAX_BYTES * 4);
      finalizeWorker(worker, exitCode, signal, resultText);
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
): { stream: string; offset: number; bytes: number; text: string } {
  const run = getCodexWorkerRun(userId, executionId);
  if (!run || run.delegationId !== delegationId) {
    fail(404, "not_found", "worker run not found");
  }
  const file =
    stream === "stdout" ? WORKER_STDOUT : stream === "stderr" ? WORKER_STDERR : WORKER_RESULT;
  const filePath = path.join(workerDir(executionId), file);
  const size = fileSize(filePath);
  const start = Math.min(Math.max(0, offset), size);
  const count = Math.min(Math.max(1, limit), LOG_READ_MAX_BYTES, Math.max(1, size - start));
  if (size === 0) return { stream, offset: start, bytes: 0, text: "" };
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(count);
      const bytes = fs.readSync(fd, buffer, 0, count, start);
      return { stream, offset: start + bytes, bytes, text: buffer.toString("utf8", 0, bytes) };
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
    if (run.state === "queued" || run.state === "dispatching" || run.state === "running") {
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
    worker.child?.kill();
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
      maxTokens: null,
      maxWallMs: null,
      spentTokens: spentTokens(userId),
      activeWorkers: activeForUser(userId).length,
      lastError: null,
    };
  }
  const maxWorkers = Math.min(Math.max(Number(options.maxWorkers ?? 2), 1), 4);
  const maxTokens = Math.min(Math.max(Number(options.maxTokens ?? 200_000), 1_000), 10_000_000);
  const maxWallMs = Math.min(Math.max(Number(options.maxWallMs ?? 30 * 60_000), 60_000), 24 * 3600_000);
  const controller: ContinuousController = current ?? {
    userId,
    maxWorkers,
    maxTokens,
    maxWallMs,
    startedAt: Date.now(),
    paused: false,
    lastError: null,
    timer: null,
  };
  controller.maxWorkers = maxWorkers;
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
  return listCodexWorkerRuns(userId)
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
  const running = activeForUser(userId);
  if (running.length >= controller.maxWorkers) return;
  const plans = listDelegations(userId).filter(
    (plan) =>
      plan.status === "planned" &&
      plan.targetProviderId === "codex" &&
      plan.permission !== "readonly" &&
      plan.expiresAt > Date.now(),
  );
  for (const plan of plans) {
    if (running.length >= controller.maxWorkers) return;
    const intent = getDelegationDispatchIntent(userId, plan.id);
    if (!intent || intent.status !== "confirmed") continue;
    if (getLatestCodexWorkerRun(userId, plan.id)) continue;
    try {
      await startCodexWorker(userId, plan.id, {
        taskPrompt: plan.taskPrompt,
        mode: "continuous",
      });
      return;
    } catch (error) {
      controller.lastError =
        error instanceof Error ? error.message : "continuous worker dispatch failed";
    }
  }
}

export function continuousStatusForUser(userId: string): {
  enabled: boolean;
  paused: boolean;
  startedAt: number | null;
  maxWorkers: number | null;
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
      worker.child?.kill();
    } catch {
      /* the row is settled below */
    }
  }
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (active.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  for (const worker of [...active.values()]) {
    finalizeWorker(worker, null, null, null, "outcome_unknown");
  }
  active.clear();
}
