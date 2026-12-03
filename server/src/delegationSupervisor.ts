import type { ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "./db.js";
import {
  getDelegation,
  getDelegationDispatchIntent,
  getHost,
  getWorkspace,
} from "./db.js";
import { env, ensureDataDir } from "./env.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope } from "./hostPathScope.js";
import { sameHostPath, verifyScopedHostRealPath } from "./hostPathRealPath.js";
import {
  redactRuntimeSecrets,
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
import {
  activeWorkers,
  type ActiveWorker,
  type CodexWorkerMode,
} from "./delegationWorkerActivity.js";
export type { CodexWorkerMode };
import { fail } from "./delegationWorkerError.js";
export { DelegationWorkerError } from "./delegationWorkerError.js";
import {
  LOG_READ_DEFAULT_BYTES,
  LOG_READ_MAX_BYTES,
  LOG_TOTAL_MAX_BYTES,
  SUMMARY_MAX_BYTES,
  WORKER_RESULT,
  WORKER_ROOT_NAME,
  WORKER_STDERR,
  WORKER_STDOUT,
  cleanupWorkerWorktree,
  boundedText,
  fileSize,
  fetchRemoteResult,
  readBoundedFile,
  removeRemoteDir,
  remoteWorkerDir,
  secureRemoteDir,
  spawnWorker,
  terminateWorker,
} from "./delegationWorkerFiles.js";
import {
  codexWorkerSnapshot,
  parseWorkerMeta,
  type CodexWorkerMeta,
  type CodexWorkerSnapshot,
} from "./delegationWorkerSnapshot.js";
export type {
  CodexWorkerMeta,
  CodexWorkerSnapshot,
};
import { finalizeWorker } from "./delegationWorkerCompletion.js";
import {
  bindContinuousWorkerStarter,
  stopContinuousControllers,
  type ContinuousOptions,
} from "./delegationSupervisorContinuous.js";
export {
  configureContinuousMode,
  continuousStatusForUser,
  tickContinuous,
} from "./delegationSupervisorContinuous.js";
import { resolveDelegationWritePolicy } from "./delegationWritePolicy.js";
import {
  createWorkerWorktree,
  createRemoteWorkerWorktree,
  type WorkerWorktreeInfo,
} from "./delegationWorktree.js";

const SUPERVISOR_STOP_TIMEOUT_MS = 3_000;
const WORKER_EXECUTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  activeWorkers.set(executionId, worker);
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
    activeWorkers.delete(executionId);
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
  const worker = activeWorkers.get(executionId);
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

bindContinuousWorkerStarter((userId, delegationId, options) =>
  startCodexWorker(userId, delegationId, options),
);

export function activeWorkerDebug(): Array<{
  executionId: string;
  pid: number | null;
  exitCode: number | null;
  signalCode: string | null;
  settled: boolean;
}> {
  return [...activeWorkers.values()].map((worker) => ({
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
  stopContinuousControllers();
  const workers = [...activeWorkers.values()];
  for (const worker of workers) {
    try {
      terminateWorker(worker);
    } catch {
      /* the row is settled below */
    }
  }
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (activeWorkers.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }
  for (const worker of [...activeWorkers.values()]) {
    terminateWorker(worker, true);
    await finalizeWorker(worker, null, null, null, "outcome_unknown");
  }
  activeWorkers.clear();
}
