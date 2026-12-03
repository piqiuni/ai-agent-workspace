import {
  getDelegationDispatchIntent,
  listDelegationQueueExecutionStatuses,
  listDelegations,
} from "./db.js";
import { fail } from "./delegationWorkerError.js";
import { activeWorkers, type ActiveWorker } from "./delegationWorkerActivity.js";
import { boundedText } from "./delegationWorkerFiles.js";
import {
  getLatestCodexWorkerRun,
  listCodexWorkerRuns,
} from "./delegationWorkerStore.js";
import { parseWorkerMeta } from "./delegationWorkerSnapshot.js";
import { scheduleDelegationWorkers } from "./delegationWorkerSchedule.js";

const CONTINUOUS_TICK_MS = 2_000;
const CONTINUOUS_MAX_RUNS_DEFAULT = 8;
const CONTINUOUS_MAX_RUNS_LIMIT = 50;
const CONTINUOUS_LAST_ERROR_MAX_BYTES = 1_000;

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

export interface ContinuousOptions {
  enabled: boolean;
  maxWorkers?: number;
  maxRuns?: number;
  maxTokens?: number;
  maxWallMs?: number;
}

type ContinuousWorkerStarter = (
  userId: string,
  delegationId: string,
  options: { taskPrompt: string; mode: "continuous" },
) => Promise<unknown>;

const continuous = new Map<string, ContinuousController>();
let starter: ContinuousWorkerStarter | null = null;

export function bindContinuousWorkerStarter(next: ContinuousWorkerStarter): void {
  starter = next;
}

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

function activeForUser(userId: string): ActiveWorker[] {
  return [...activeWorkers.values()].filter((worker) => worker.userId === userId);
}

function spentTokens(userId: string): number {
  return listCodexWorkerRuns(userId, 200)
    .map((run) => parseWorkerMeta(run)?.tokensUsed ?? 0)
    .reduce((sum, value) => sum + value, 0);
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

export async function tickContinuous(userId: string): Promise<void> {
  const controller = continuous.get(userId);
  if (!controller || controller.paused || !starter) return;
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
      await starter(userId, plan.id, {
        taskPrompt: plan.taskPrompt,
        mode: "continuous",
      });
      controller.runsStarted += 1;
    } catch (error) {
      controller.lastError = boundedText(
        error instanceof Error ? error.message : "continuous worker dispatch failed",
        CONTINUOUS_LAST_ERROR_MAX_BYTES,
      );
    }
  }
}

/** Completion notifies the same controller instead of keeping a second timer. */
export function notifyContinuousWorkerFinished(userId: string, succeeded: boolean): void {
  const controller = continuous.get(userId);
  if (controller && !succeeded) {
    controller.paused = true;
    controller.lastError = "continuous worker failed";
  }
  void tickContinuous(userId);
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

export function stopContinuousControllers(): void {
  for (const controller of continuous.values()) {
    if (controller.timer) clearInterval(controller.timer);
    controller.timer = null;
  }
  continuous.clear();
}

export function pauseContinuousForSummaryFailure(
  userId: string,
  message: string,
): void {
  const controller = continuous.get(userId);
  if (!controller) return;
  controller.paused = true;
  controller.lastError = `automatic summary return failed: ${boundedText(
    message,
    CONTINUOUS_LAST_ERROR_MAX_BYTES,
  )}`;
}
