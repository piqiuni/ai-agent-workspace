import crypto from "node:crypto";
import fs from "node:fs";
import {
  canTransitionRuntime,
  isTerminalRuntimeState,
  boundRuntimeResult,
  type DelegationRuntimeResult,
  type DelegationRuntimeState,
} from "./delegationRuntime.js";
import { describeDelegationWritePolicy } from "./delegationWritePolicy.js";
import {
  getCodexWorkerRun,
  transitionCodexWorkerRun,
} from "./delegationWorkerStore.js";
import { renderWorkerResult, WORKER_RESULT_VERSION } from "./delegationWorkerResult.js";
import {
  activeWorkers,
  type ActiveWorker,
} from "./delegationWorkerActivity.js";
import {
  boundedSummary,
  boundedText,
  collectWorkerWorktreeEvidence,
  fileSize,
  parseTokensUsed,
  removeRemoteDir,
} from "./delegationWorkerFiles.js";
import {
  attemptWorkerSummaryReturn,
} from "./delegationWorkerSummaryReturn.js";
import {
  notifyContinuousWorkerFinished,
  pauseContinuousForSummaryFailure,
} from "./delegationSupervisorContinuous.js";

function workerResult(
  worker: ActiveWorker,
  exitCode: number | null,
  signal: string | null,
  resultText: string | null,
  state: DelegationRuntimeState,
  worktreeEvidence: { changedFiles: string[]; diffStat: string } | null,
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

export async function finalizeWorker(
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
  activeWorkers.delete(worker.executionId);
  if (
    settled &&
    worker.mode === "continuous" &&
    nextState === "succeeded" &&
    summary &&
    worker.sourceHostId &&
    worker.sourceSessionId
  ) {
    worker.reinjected = true;
    try {
      const attempt = await attemptWorkerSummaryReturn(
        worker.userId,
        worker.delegationId,
        worker.executionId,
      );
      if (attempt.receipt.state !== "accepted") {
        pauseContinuousForSummaryFailure(
          worker.userId,
          attempt.receipt.error ?? "summary was not accepted by the Provider",
        );
      }
    } catch (error) {
      pauseContinuousForSummaryFailure(
        worker.userId,
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }
  if (worker.remoteDir && worker.host.config.kind === "ssh") {
    void removeRemoteDir(worker.host, worker.remoteDir);
  }
  if (worker.mode === "continuous") {
    notifyContinuousWorkerFinished(worker.userId, nextState === "succeeded");
  }
}
