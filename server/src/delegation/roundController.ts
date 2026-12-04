import type { DelegationQueueExecutionStatus } from "../contracts.js";
import {
  ensureDelegationReviewController,
  getDelegationReviewController,
  getLatestDelegationRuntimeRun,
  recordDelegationReviewAggregation,
  toControllerSnapshot,
  transitionDelegationReviewController,
  type DelegationReviewControllerPatch,
  type DelegationReviewRow,
} from "../db.js";
import { projectDelegationReviewRounds } from "../delegationReviewRounds.js";
import { redactRuntimeSecrets } from "../delegationRuntime.js";
import { redactAbsolutePaths } from "../probe.js";
import type {
  DelegationReviewRoundsProjection,
  DelegationReviewWorkerEvidence,
} from "../delegationReviewRoundsContract.js";
import {
  aggregateDelegationReviewRounds,
  reinjectAggregatedSummary,
} from "./roundAggregation.js";
import {
  defaultRoundBudget,
  DelegationRoundControllerError,
  isTerminalRoundControllerState,
  normalizeRoundBudget,
  type DelegationRoundAggregation,
  type DelegationRoundBudget,
  type DelegationRoundControllerSnapshot,
  type DelegationRoundControllerState,
  type RoundControllerAdvanceResult,
  type RoundControllerAggregateResult,
  type RoundControllerCancelResult,
  type RoundControllerPlan,
  type RoundControllerPorts,
  type RoundPlanCancelOutcome,
  type RoundPlanDispatchSkipped,
  type RoundPlanDispatchSuccess,
} from "./roundControllerContract.js";
import {
  createDefaultRoundPlanDispatcher,
  defaultIsHostDisconnected,
} from "./roundDispatcher.js";

const ACTIVE_EXECUTION_STATES = new Set<DelegationQueueExecutionStatus>([
  "queued",
  "dispatching",
  "running",
  "cancel_requested",
]);

export interface RoundControllerContextInput {
  userId: string;
  review: DelegationReviewRow;
  plans: RoundControllerPlan[];
  executionStatuses: ReadonlyMap<string, DelegationQueueExecutionStatus | null>;
  workers: ReadonlyMap<string, DelegationReviewWorkerEvidence>;
}

function projectReview(
  input: RoundControllerContextInput,
  now: number,
): DelegationReviewRoundsProjection {
  return projectDelegationReviewRounds({
    review: {
      status: input.review.status,
      planIds: input.review.planIds,
      maxRounds: input.review.maxRounds,
    },
    plans: input.plans,
    executionStatuses: input.executionStatuses,
    workers: input.workers,
    computedAt: now,
  });
}

function observedTokens(
  reviewPlanIds: string[],
  workers: ReadonlyMap<string, DelegationReviewWorkerEvidence>,
): number {
  let total = 0;
  for (const planId of reviewPlanIds) {
    const tokens = workers.get(planId)?.workerResult?.tokensUsed;
    if (typeof tokens === "number" && Number.isSafeInteger(tokens) && tokens > 0) {
      total += tokens;
    }
  }
  return total;
}

function collectActiveExecutions(
  userId: string,
  reviewPlanIds: string[],
  executionStatuses: ReadonlyMap<string, DelegationQueueExecutionStatus | null>,
  workers: ReadonlyMap<string, DelegationReviewWorkerEvidence>,
  recordedExecutionIds: string[],
): Array<{ planId: string; executionId: string }> {
  const byExecId = new Map<string, string>();
  for (const planId of reviewPlanIds) {
    const status = executionStatuses.get(planId) ?? workers.get(planId)?.state ?? null;
    if (!status || !ACTIVE_EXECUTION_STATES.has(status)) continue;
    const workerExec = workers.get(planId)?.executionId;
    if (workerExec) {
      byExecId.set(workerExec, planId);
      continue;
    }
    const latestRun = getLatestDelegationRuntimeRun(userId, planId);
    if (latestRun && ACTIVE_EXECUTION_STATES.has(latestRun.state)) {
      byExecId.set(latestRun.executionId, planId);
    }
  }
  for (const execId of recordedExecutionIds) {
    if (byExecId.has(execId)) continue;
    for (const planId of reviewPlanIds) {
      const latestRun = getLatestDelegationRuntimeRun(userId, planId);
      if (latestRun?.executionId === execId && ACTIVE_EXECUTION_STATES.has(latestRun.state)) {
        byExecId.set(execId, planId);
        break;
      }
    }
  }
  return Array.from(byExecId.entries()).map(([executionId, planId]) => ({ planId, executionId }));
}

function computePlanTopologicalRounds(
  reviewPlanIds: string[],
  plans: RoundControllerPlan[],
): Map<string, number> {
  const reviewedSet = new Set(reviewPlanIds);
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  const depthCache = new Map<string, number>();

  const depthOf = (id: string, stack: ReadonlySet<string>): number => {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return 0;
    const plan = planById.get(id);
    if (!plan) return 0;
    const nextStack = new Set(stack);
    nextStack.add(id);
    let maxDep = -1;
    for (const depId of plan.dependsOn) {
      if (reviewedSet.has(depId)) maxDep = Math.max(maxDep, depthOf(depId, nextStack));
    }
    const depth = maxDep + 1;
    depthCache.set(id, depth);
    return depth;
  };

  return new Map(reviewPlanIds.map((id) => [id, depthOf(id, new Set()) + 1]));
}

function budgetsEqual(a: DelegationRoundBudget, b: DelegationRoundBudget): boolean {
  return (
    a.maxRounds === b.maxRounds &&
    a.maxDispatches === b.maxDispatches &&
    a.maxParallel === b.maxParallel &&
    a.maxTokens === b.maxTokens &&
    a.maxWallMs === b.maxWallMs
  );
}

/** Strictly read-only inspection of a review's round controller and aggregation. */
export function inspectDelegationReviewController(
  input: RoundControllerContextInput & { now?: number },
): {
  controller: DelegationRoundControllerSnapshot;
  projection: DelegationReviewRoundsProjection;
  aggregation: DelegationRoundAggregation;
} {
  const now = input.now ?? Date.now();
  const projection = projectReview(input, now);
  const existing = getDelegationReviewController(input.userId, input.review.id);
  const controller: DelegationRoundControllerSnapshot = existing
    ? toControllerSnapshot(existing)
    : {
        reviewId: input.review.id,
        state: "idle",
        revision: 0,
        currentRound: 0,
        completedRounds: projection.rounds.filter((r) => r.status === "complete").length,
        dispatchesUsed: 0,
        tokensUsed: observedTokens(input.review.planIds, input.workers),
        budget: defaultRoundBudget(input.review.maxRounds, input.review.planIds.length),
        activeExecutionIds: [],
        terminalReasonCode: null,
        terminalReason: null,
        lastAggregationDigest: null,
        lastAggregationStatus: null,
        reinjectedDigest: null,
        reinjectedAt: null,
        startedAt: null,
        endedAt: null,
        createdAt: input.review.createdAt,
        updatedAt: input.review.updatedAt,
      };
  const aggregation = aggregateDelegationReviewRounds({
    review: input.review,
    projection,
    plans: input.plans,
    workers: input.workers,
    controllerState: controller.state,
    now,
  });
  return { controller, projection, aggregation };
}

/**
 * Advance the finite-round controller by at most one dependency frontier step.
 * Requires confirmed review + explicit `confirm: true` on every call.
 */
export async function advanceDelegationReviewController(
  input: RoundControllerContextInput & {
    confirm: unknown;
    budget?: unknown;
    ports?: RoundControllerPorts;
  },
): Promise<RoundControllerAdvanceResult> {
  if (input.review.status === "pending_confirmation") {
    throw new DelegationRoundControllerError(
      409,
      "review_confirmation_required",
      "delegation review must be confirmed before advancing rounds",
    );
  }
  if (input.review.status === "canceled") {
    throw new DelegationRoundControllerError(
      409,
      "review_canceled",
      "delegation review is canceled",
    );
  }
  if (input.confirm !== true) {
    throw new DelegationRoundControllerError(
      400,
      "confirmation_required",
      "controller advance requires explicit confirm: true",
    );
  }

  const now = input.ports?.now?.() ?? Date.now();
  const validatedBudget = normalizeRoundBudget(
    input.review.maxRounds,
    input.review.planIds.length,
    input.budget,
  );
  const existing = ensureDelegationReviewController({
    userId: input.userId,
    reviewId: input.review.id,
    budget: validatedBudget,
    now,
  });

  if (isTerminalRoundControllerState(existing.state)) {
    throw new DelegationRoundControllerError(
      409,
      "controller_terminal",
      `round controller is already in terminal state ${existing.state} and cannot be replayed`,
      { state: existing.state },
    );
  }
  if (existing.state === "advancing") {
    throw new DelegationRoundControllerError(
      409,
      "controller_state_conflict",
      "round controller is already advancing",
    );
  }
  if (
    existing.startedAt !== null &&
    input.budget !== undefined &&
    !budgetsEqual(validatedBudget, existing.budget)
  ) {
    throw new DelegationRoundControllerError(
      409,
      "budget_locked",
      "round controller budget cannot be modified after execution has started",
    );
  }

  const budget = existing.startedAt === null ? validatedBudget : existing.budget;
  const startedAt = existing.startedAt ?? now;
  const projection = projectReview(input, now);
  const completedRounds = projection.rounds.filter((r) => r.status === "complete").length;
  const tokensUsed = Math.max(
    existing.tokensUsed,
    observedTokens(input.review.planIds, input.workers),
  );
  const activeExecutionIds = collectActiveExecutions(
    input.userId,
    input.review.planIds,
    input.executionStatuses,
    input.workers,
    existing.activeExecutionIds,
  ).map((entry) => entry.executionId);

  const claimed = transitionDelegationReviewController({
    userId: input.userId,
    reviewId: input.review.id,
    expectedRevision: existing.revision,
    expectedStates: ["idle", "observing"],
    nextState: "advancing",
    patch: { startedAt, budget, completedRounds, tokensUsed, activeExecutionIds },
    now,
  });
  if (!claimed) {
    throw new DelegationRoundControllerError(
      409,
      "controller_state_conflict",
      "round controller state changed concurrently",
    );
  }

  const settle = (
    nextState: DelegationRoundControllerState,
    patch: DelegationReviewControllerPatch,
  ): DelegationRoundControllerSnapshot => {
    const updated = transitionDelegationReviewController({
      userId: input.userId,
      reviewId: input.review.id,
      expectedRevision: claimed.revision,
      expectedStates: ["advancing"],
      nextState,
      patch,
      now,
    });
    if (updated) return toControllerSnapshot(updated);
    const latest = getDelegationReviewController(input.userId, input.review.id);
    if (latest) return toControllerSnapshot(latest);
    throw new DelegationRoundControllerError(
      409,
      "controller_state_conflict",
      "round controller changed before transition settled",
    );
  };

  if (
    projection.plans.length === input.review.planIds.length &&
    projection.plans.length > 0 &&
    projection.plans.every((entry) => entry.status === "complete")
  ) {
    return {
      controller: settle("completed", {
        completedRounds,
        activeExecutionIds: [],
        terminalReasonCode: "all_plans_completed",
        terminalReason: "all reviewed delegation plans completed",
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const unknownPlan = projection.plans.find(
    (entry) =>
      entry.executionStatus === "outcome_unknown" ||
      entry.blockedBy?.reason === "runtime_outcome_unknown" ||
      entry.blockedBy?.reason === "dependency_outcome_unknown",
  );
  if (unknownPlan) {
    return {
      controller: settle("outcome_unknown", {
        activeExecutionIds,
        terminalReasonCode: "plan_outcome_unknown",
        terminalReason: `plan ${unknownPlan.planId} reached outcome_unknown and cannot be replayed`,
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const planById = new Map(input.plans.map((plan) => [plan.id, plan]));
  const isHostDisconnected =
    input.ports?.isHostDisconnected ?? defaultIsHostDisconnected;

  for (const planRound of projection.plans) {
    if (planRound.status === "complete") continue;
    const plan = planById.get(planRound.planId);
    if (plan && isHostDisconnected(input.userId, plan.targetHostId)) {
      return {
        controller: settle("disconnected", {
          activeExecutionIds,
          terminalReasonCode: "host_disconnected",
          terminalReason: `target Host ${plan.targetHostId} is offline or requires authentication`,
          endedAt: now,
        }),
        dispatched: [],
        skipped: [],
        projection,
      };
    }
  }

  if (now - startedAt >= budget.maxWallMs) {
    return {
      controller: settle("budget_exhausted", {
        activeExecutionIds,
        terminalReasonCode: "budget_wall_ms_exhausted",
        terminalReason: `wall-clock budget (${budget.maxWallMs}ms) exhausted`,
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }
  if (tokensUsed >= budget.maxTokens) {
    return {
      controller: settle("budget_exhausted", {
        activeExecutionIds,
        terminalReasonCode: "budget_tokens_exhausted",
        terminalReason: `token budget (${budget.maxTokens}) exhausted`,
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const hasInFlightPlan = input.review.planIds.some((planId) => {
    const status = input.executionStatuses.get(planId) ?? input.workers.get(planId)?.state ?? null;
    return status !== null && ACTIVE_EXECUTION_STATES.has(status);
  });
  if (activeExecutionIds.length > 0 || hasInFlightPlan) {
    const activeRound =
      projection.rounds.find((r) => r.status !== "complete")?.index ?? claimed.currentRound;
    return {
      controller: settle("observing", {
        currentRound: Math.max(claimed.currentRound, activeRound),
        completedRounds,
        activeExecutionIds,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const trueRounds = computePlanTopologicalRounds(input.review.planIds, input.plans);
  const readyPlans = projection.plans.filter((entry) => entry.status === "ready");
  if (readyPlans.length === 0) {
    const firstBlocked = projection.plans.find((entry) => entry.blockedBy !== null);
    return {
      controller: settle("blocked", {
        activeExecutionIds: [],
        terminalReasonCode: firstBlocked?.blockedBy?.reason ?? "frontier_blocked",
        terminalReason: firstBlocked
          ? `frontier blocked by plan ${firstBlocked.planId} (${firstBlocked.blockedBy?.reason})`
          : "no ready delegation plans remain in the dependency frontier",
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const frontierRound = Math.min(...readyPlans.map((e) => trueRounds.get(e.planId) ?? 1));
  if (frontierRound > budget.maxRounds) {
    return {
      controller: settle("budget_exhausted", {
        activeExecutionIds: [],
        terminalReasonCode: "budget_rounds_exhausted",
        terminalReason: `round budget (${budget.maxRounds}) exhausted before round ${frontierRound}`,
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const remainingDispatches = budget.maxDispatches - claimed.dispatchesUsed;
  if (remainingDispatches <= 0) {
    return {
      controller: settle("budget_exhausted", {
        activeExecutionIds: [],
        terminalReasonCode: "budget_dispatches_exhausted",
        terminalReason: `dispatch budget (${budget.maxDispatches}) exhausted`,
        endedAt: now,
      }),
      dispatched: [],
      skipped: [],
      projection,
    };
  }

  const frontierBatch = readyPlans
    .filter((entry) => (trueRounds.get(entry.planId) ?? 1) === frontierRound)
    .slice(0, Math.min(budget.maxParallel, remainingDispatches));
  const dispatcher =
    input.ports?.dispatcher ??
    createDefaultRoundPlanDispatcher({
      readCapabilityEvidence: input.ports?.readCapabilityEvidence,
      evaluateDispatch: input.ports?.evaluateDispatch,
      isHostDisconnected,
    });

  const dispatched: RoundPlanDispatchSuccess[] = [];
  const skipped: RoundPlanDispatchSkipped[] = [];
  const nextActiveIds: string[] = [];
  let dispatchesUsed = claimed.dispatchesUsed;
  let hardTerminal: {
    state: "disconnected" | "outcome_unknown";
    code: string;
    reason: string;
  } | null = null;

  for (const candidate of frontierBatch) {
    const plan = planById.get(candidate.planId);
    if (!plan) {
      skipped.push({
        ok: false,
        planId: candidate.planId,
        code: "plan_not_found",
        reason: "delegation plan not found",
        terminalState: "blocked",
      });
      continue;
    }
    let outcome;
    try {
      outcome = await dispatcher.dispatchPlan({
        userId: input.userId,
        reviewId: input.review.id,
        plan,
        now,
      });
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : "round plan dispatch failed";
      const reason =
        redactRuntimeSecrets(redactAbsolutePaths(raw) ?? "").trim() ||
        "round plan dispatch threw unexpectedly";
      skipped.push({
        ok: false,
        planId: candidate.planId,
        code: "dispatch_outcome_unknown",
        reason,
        terminalState: "outcome_unknown",
      });
      hardTerminal = {
        state: "outcome_unknown",
        code: "dispatch_outcome_unknown",
        reason,
      };
      break;
    }
    if (outcome.ok) {
      dispatched.push(outcome);
      dispatchesUsed += 1;
      if (ACTIVE_EXECUTION_STATES.has(outcome.state)) nextActiveIds.push(outcome.executionId);
      continue;
    }
    skipped.push(outcome);
    if (outcome.terminalState === "outcome_unknown" || outcome.terminalState === "disconnected") {
      hardTerminal = { state: outcome.terminalState, code: outcome.code, reason: outcome.reason };
      break;
    }
  }

  if (hardTerminal) {
    return {
      controller: settle(hardTerminal.state, {
        currentRound: Math.max(claimed.currentRound, frontierRound),
        dispatchesUsed,
        activeExecutionIds: nextActiveIds,
        terminalReasonCode: hardTerminal.code,
        terminalReason: hardTerminal.reason,
        endedAt: now,
      }),
      dispatched,
      skipped,
      projection,
    };
  }

  if (dispatched.length === 0) {
    const firstSkipped = skipped[0];
    return {
      controller: settle("blocked", {
        currentRound: Math.max(claimed.currentRound, frontierRound),
        dispatchesUsed,
        activeExecutionIds: [],
        terminalReasonCode: firstSkipped?.code ?? "dispatch_blocked",
        terminalReason: firstSkipped?.reason ?? "no plans in the current frontier could be dispatched",
        endedAt: now,
      }),
      dispatched,
      skipped,
      projection,
    };
  }

  return {
    controller: settle("observing", {
      currentRound: Math.max(claimed.currentRound, frontierRound),
      completedRounds,
      dispatchesUsed,
      activeExecutionIds: nextActiveIds,
    }),
    dispatched,
    skipped,
    projection,
  };
}

/**
 * Cancel the round controller and any in-flight runtime executions.
 * Any unconfirmed execution cancellation settles to `outcome_unknown`.
 */
export async function cancelDelegationReviewController(
  input: RoundControllerContextInput & { ports?: RoundControllerPorts },
): Promise<RoundControllerCancelResult> {
  const now = input.ports?.now?.() ?? Date.now();
  const projection = projectReview(input, now);
  const existing = ensureDelegationReviewController({
    userId: input.userId,
    reviewId: input.review.id,
    budget: defaultRoundBudget(input.review.maxRounds, input.review.planIds.length),
    now,
  });
  if (isTerminalRoundControllerState(existing.state)) {
    throw new DelegationRoundControllerError(
      409,
      "controller_already_terminal",
      `round controller is already ${existing.state}`,
      { state: existing.state },
    );
  }

  const activeExecutions = collectActiveExecutions(
    input.userId,
    input.review.planIds,
    input.executionStatuses,
    input.workers,
    existing.activeExecutionIds,
  );
  const dispatcher =
    input.ports?.dispatcher ??
    createDefaultRoundPlanDispatcher({
      readCapabilityEvidence: input.ports?.readCapabilityEvidence,
      evaluateDispatch: input.ports?.evaluateDispatch,
      isHostDisconnected: input.ports?.isHostDisconnected,
    });

  const canceledExecutions: RoundPlanCancelOutcome[] = [];
  for (const exec of activeExecutions) {
    try {
      canceledExecutions.push(
        await dispatcher.cancelExecution({
          userId: input.userId,
          planId: exec.planId,
          executionId: exec.executionId,
          now,
        }),
      );
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message : "cancellation threw unexpectedly";
      canceledExecutions.push({
        planId: exec.planId,
        executionId: exec.executionId,
        state: "outcome_unknown",
        confirmed: false,
        errorCode: "cancel_outcome_unknown",
        error:
          redactRuntimeSecrets(redactAbsolutePaths(raw) ?? "").trim() ||
          "cancellation threw unexpectedly",
      });
    }
  }

  const anyUnconfirmed = canceledExecutions.some(
    (entry) => !entry.confirmed || entry.state === "outcome_unknown",
  );
  const latest = getDelegationReviewController(input.userId, input.review.id) ?? existing;
  if (isTerminalRoundControllerState(latest.state)) {
    return { controller: toControllerSnapshot(latest), canceledExecutions, projection };
  }

  const settled = transitionDelegationReviewController({
    userId: input.userId,
    reviewId: input.review.id,
    expectedRevision: latest.revision,
    expectedStates: ["idle", "advancing", "observing"],
    nextState: anyUnconfirmed ? "outcome_unknown" : "canceled",
    patch: {
      activeExecutionIds: [],
      terminalReasonCode: anyUnconfirmed ? "cancel_outcome_unknown" : "user_canceled",
      terminalReason: anyUnconfirmed
        ? "cancellation could not be confirmed for one or more in-flight executions"
        : "round controller canceled by user",
      endedAt: now,
    },
    now,
  });
  if (!settled) {
    const reread = getDelegationReviewController(input.userId, input.review.id);
    if (reread) return { controller: toControllerSnapshot(reread), canceledExecutions, projection };
    throw new DelegationRoundControllerError(
      409,
      "controller_state_conflict",
      "round controller changed concurrently during cancellation",
    );
  }
  return { controller: toControllerSnapshot(settled), canceledExecutions, projection };
}

/** Generate bounded main-Agent aggregation with optional idempotent reinjection. */
export async function aggregateDelegationReviewController(
  input: RoundControllerContextInput & { reinject?: boolean; ports?: RoundControllerPorts },
): Promise<RoundControllerAggregateResult> {
  const now = input.ports?.now?.() ?? Date.now();
  const projection = projectReview(input, now);
  let row = ensureDelegationReviewController({
    userId: input.userId,
    reviewId: input.review.id,
    budget: defaultRoundBudget(input.review.maxRounds, input.review.planIds.length),
    now,
  });

  const aggregation = aggregateDelegationReviewRounds({
    review: input.review,
    projection,
    plans: input.plans,
    workers: input.workers,
    controllerState: row.state,
    now,
  });

  row =
    recordDelegationReviewAggregation({
      userId: input.userId,
      reviewId: input.review.id,
      digest: aggregation.digest,
      status: aggregation.status,
      now,
    }) ?? row;

  if (input.reinject === true) {
    const reinjected = await reinjectAggregatedSummary({
      userId: input.userId,
      controller: row,
      aggregation,
      injectSummary: input.ports?.injectSummary,
      now,
    });
    row = reinjected.controller;
    aggregation.reinjection = reinjected.reinjection;
  }

  return { controller: toControllerSnapshot(row), aggregation, projection };
}
