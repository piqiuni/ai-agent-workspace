import type {
  DelegationQueueExecutionStatus,
} from "./contracts.js";
import {
  MAX_DELEGATION_REVIEW_PLANS,
  MAX_DELEGATION_REVIEW_ROUNDS,
} from "./delegationReviews.js";
import {
  RUNTIME_RESULT_FILES_LIMIT,
  boundRuntimeResult,
  type DelegationRuntimeResult,
} from "./delegationRuntime.js";
import type { WorkerResultDocument } from "./delegationWorkerResult.js";
import type {
  DelegationReviewPlanRound,
  DelegationReviewRoundBlockReason,
  DelegationReviewRoundBlockedBy,
  DelegationReviewRoundState,
  DelegationReviewRoundsProjection,
  DelegationReviewRoundsSource,
  DelegationReviewSummaryStatus,
  DelegationReviewWorkerEvidence,
} from "./delegationReviewRoundsContract.js";

type RoundSourcePlan = DelegationReviewRoundsSource["plans"][number];

const SUCCESS_RUNTIME_STATES = new Set<DelegationQueueExecutionStatus>([
  "succeeded",
  "completed_with_diff",
]);
const FAILED_RUNTIME_STATES = new Set<DelegationQueueExecutionStatus>([
  "failed",
  "canceled",
  "outcome_unknown",
]);
const ACTIVE_RUNTIME_STATES = new Set<DelegationQueueExecutionStatus>([
  "queued",
  "dispatching",
  "running",
  "cancel_requested",
]);
const MAX_TESTS = 200;
const MAX_TEST_CHARS = 512;

interface EvaluatedPlan {
  status: DelegationReviewRoundState;
  executionStatus: DelegationQueueExecutionStatus | null;
  blockedBy: DelegationReviewRoundBlockedBy | null;
}

function planExpired(
  plan: RoundSourcePlan,
  computedAt: number,
): boolean {
  return plan.expiresAt <= computedAt;
}

function planBlockReason(
  plan: RoundSourcePlan,
  computedAt: number,
): DelegationReviewRoundBlockReason | null {
  if (plan.status === "canceled") return "plan_canceled";
  if (plan.status === "expired" || planExpired(plan, computedAt)) {
    return "plan_expired";
  }
  return null;
}

function dependencyReason(
  dependency: EvaluatedPlan,
): DelegationReviewRoundBlockReason {
  switch (dependency.blockedBy?.reason) {
    case "plan_canceled":
    case "runtime_canceled":
      return "dependency_canceled";
    case "plan_expired":
    case "dependency_expired":
      return "dependency_expired";
    case "runtime_failed":
    case "dependency_failed":
      return "dependency_failed";
    case "runtime_outcome_unknown":
    case "dependency_outcome_unknown":
      return "dependency_outcome_unknown";
    case "dependency_missing":
      return "dependency_missing";
    case "dependency_cycle":
      return "dependency_cycle";
    default:
      return "dependency_blocked";
  }
}

function boundedWorkerResult(
  workerResult: WorkerResultDocument | null,
  result: DelegationRuntimeResult | null,
): DelegationRuntimeResult | null {
  if (workerResult) {
    return boundRuntimeResult({
      summary: workerResult.summary ?? result?.summary,
      changedFiles: workerResult.changedFiles ?? result?.changedFiles,
      artifactRefs: result?.artifactRefs,
      errorCode: result?.errorCode,
      error: workerResult.failureReason ?? result?.error,
    });
  }
  if (result) {
    return boundRuntimeResult({
      summary: result.summary,
      changedFiles: result.changedFiles,
      artifactRefs: result.artifactRefs,
      errorCode: result.errorCode,
      error: result.error,
    });
  }
  return null;
}

function boundedTests(workerResult: WorkerResultDocument | null): string[] {
  if (!workerResult) return [];
  const tests: string[] = [];
  for (
    let index = 0;
    index < workerResult.tests.length && tests.length < MAX_TESTS;
    index += 1
  ) {
    const test = (workerResult.tests[index] ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim();
    if (!test || test.length > MAX_TEST_CHARS) continue;
    tests.push(test);
  }
  return tests;
}

function summaryProjection(
  plan: RoundSourcePlan,
  worker: DelegationReviewWorkerEvidence | null,
  computedAt: number,
): {
  status: DelegationReviewSummaryStatus;
  result: DelegationRuntimeResult | null;
  tests: string[];
} {
  const sourceBound = Boolean(plan.sourceHostId && plan.sourceSessionId);
  const result = worker
    ? boundedWorkerResult(worker.workerResult, worker.result)
    : null;
  const tests = boundedTests(worker?.workerResult ?? null);

  if (!sourceBound) {
    return { status: "blocked", result, tests };
  }
  if (!worker) {
    return {
      status: planExpired(plan, computedAt) ? "unavailable" : "not_generated",
      result,
      tests,
    };
  }
  if (
    worker.summaryReturn &&
    (worker.summaryReturn.sourceHostId !== plan.sourceHostId ||
      worker.summaryReturn.sourceSessionId !== plan.sourceSessionId)
  ) {
    return { status: "blocked", result, tests };
  }
  if (
    worker.summaryReturn &&
    (worker.summaryReturn.state === "blocked" ||
      worker.summaryReturn.state === "outcome_unknown")
  ) {
    return { status: "blocked", result, tests };
  }
  if (worker.state === "succeeded" && result?.summary) {
    return { status: "available", result, tests };
  }
  if (worker.state === "succeeded") {
    return { status: "unavailable", result, tests };
  }
  if (
    worker.state === "failed" ||
    worker.state === "canceled" ||
    worker.state === "outcome_unknown"
  ) {
    return { status: "unavailable", result, tests };
  }
  return { status: "not_generated", result, tests };
}

function roundStatus(
  plans: DelegationReviewPlanRound[],
): DelegationReviewRoundState {
  if (plans.some((plan) => plan.status === "blocked")) return "blocked";
  if (plans.every((plan) => plan.status === "complete")) return "complete";
  if (plans.some((plan) => plan.status === "observing")) return "observing";
  return "ready";
}

function boundedRoundCount(maxRounds: number): number {
  return Math.min(
    MAX_DELEGATION_REVIEW_ROUNDS,
    Math.max(1, Math.trunc(maxRounds)),
  );
}

export function projectDelegationReviewRounds(
  source: DelegationReviewRoundsSource,
): DelegationReviewRoundsProjection {
  const computedAt = source.computedAt ?? Date.now();
  const planIds: string[] = [];
  for (
    let index = 0;
    index < source.review.planIds.length &&
    planIds.length < MAX_DELEGATION_REVIEW_PLANS;
    index += 1
  ) {
    const id = source.review.planIds[index] ?? "";
    if (!id) continue;
    if (!planIds.includes(id)) planIds.push(id);
  }
  const planById = new Map(source.plans.map((plan) => [plan.id, plan]));
  const evaluationCache = new Map<string, EvaluatedPlan>();

  const evaluate = (
    id: string,
    stack: ReadonlySet<string>,
  ): EvaluatedPlan | null => {
    const cached = evaluationCache.get(id);
    if (cached) return cached;
    const plan = planById.get(id);
    if (!plan) return null;
    if (stack.has(id)) {
      const cycle: EvaluatedPlan = {
        status: "blocked",
        executionStatus: null,
        blockedBy: { planId: id, reason: "dependency_cycle" },
      };
      evaluationCache.set(id, cycle);
      return cycle;
    }

    const executionStatus = source.executionStatuses.get(id) ?? null;
    const worker = source.workers.get(id) ?? null;
    const runtimeStatus = executionStatus ?? worker?.state ?? null;
    const ownBlock = planBlockReason(plan, computedAt);
    let value: EvaluatedPlan;
    if (source.review.status === "canceled") {
      value = {
        status: "blocked",
        executionStatus,
        blockedBy: { planId: id, reason: "review_canceled" },
      };
    } else if (ownBlock) {
      value = {
        status: "blocked",
        executionStatus,
        blockedBy: { planId: id, reason: ownBlock },
      };
    } else if (runtimeStatus && SUCCESS_RUNTIME_STATES.has(runtimeStatus)) {
      value = { status: "complete", executionStatus, blockedBy: null };
    } else if (runtimeStatus && FAILED_RUNTIME_STATES.has(runtimeStatus)) {
      const reason: DelegationReviewRoundBlockReason =
        runtimeStatus === "canceled"
          ? "runtime_canceled"
          : runtimeStatus === "outcome_unknown"
            ? "runtime_outcome_unknown"
            : "runtime_failed";
      value = {
        status: "blocked",
        executionStatus,
        blockedBy: { planId: id, reason },
      };
    } else if (runtimeStatus && ACTIVE_RUNTIME_STATES.has(runtimeStatus)) {
      value = { status: "observing", executionStatus, blockedBy: null };
    } else {
      const nextStack = new Set(stack);
      nextStack.add(id);
      const dependencies = plan.dependsOn.map((dependencyId) =>
        evaluate(dependencyId, nextStack),
      );
      const missing = plan.dependsOn.find(
        (dependencyId, index) => !dependencies[index],
      );
      const blocked = dependencies.find(
        (dependency) => dependency?.status === "blocked",
      );
      if (missing) {
        value = {
          status: "blocked",
          executionStatus,
          blockedBy: { planId: id, reason: "dependency_missing" },
        };
      } else if (blocked) {
        value = {
          status: "blocked",
          executionStatus,
          blockedBy: { planId: id, reason: dependencyReason(blocked) },
        };
      } else if (
        dependencies.some(
          (dependency) =>
            !dependency || dependency.status !== "complete",
        )
      ) {
        value = { status: "observing", executionStatus, blockedBy: null };
      } else {
        value = { status: "ready", executionStatus, blockedBy: null };
      }
    }
    evaluationCache.set(id, value);
    return value;
  };

  const evaluated = new Map<string, EvaluatedPlan>();
  for (const id of planIds) {
    const value = evaluate(id, new Set());
    if (value) evaluated.set(id, value);
  }

  const reviewedSet = new Set(planIds);
  const depthCache = new Map<string, number>();
  const depth = (id: string, stack: ReadonlySet<string>): number => {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) return 0;
    const plan = planById.get(id);
    if (!plan) return 0;
    const nextStack = new Set(stack);
    nextStack.add(id);
    let result = 0;
    for (const dependencyId of plan.dependsOn) {
      if (!reviewedSet.has(dependencyId)) continue;
      result = Math.max(result, depth(dependencyId, nextStack) + 1);
    }
    depthCache.set(id, result);
    return result;
  };

  const roundCount = boundedRoundCount(source.review.maxRounds);
  const roundIndexes = new Map<string, number>();
  for (const id of planIds) {
    roundIndexes.set(id, Math.min(depth(id, new Set()), roundCount - 1));
  }

  const plans = planIds
    .map((id) =>
      buildPlanRound(
        id,
        roundIndexes.get(id) ?? 0,
        evaluated.get(id),
        planById,
        source,
        computedAt,
      ),
    )
    .filter((plan): plan is DelegationReviewPlanRound => plan !== null);

  const rounds = Array.from({ length: roundCount }, (_, index) => {
    const plansInRound = plans.filter((plan) => plan.roundIndex === index + 1);
    return {
      index: index + 1,
      status: roundStatus(plansInRound),
      planIds: plansInRound.map((plan) => plan.planId),
      blockedBy: plansInRound
        .map((plan) => plan.blockedBy)
        .filter(
          (blocked): blocked is DelegationReviewRoundBlockedBy =>
            blocked !== null,
        ),
    };
  }).filter((round) => round.planIds.length > 0);

  let state: DelegationReviewRoundsProjection["state"];
  if (source.review.status === "pending_confirmation") {
    state = "pending_confirmation";
  } else if (
    source.review.status === "canceled" ||
    plans.every((plan) => plan.status === "blocked")
  ) {
    state = "blocked";
  } else {
    state = "round_ready";
  }

  return { computedAt, state, rounds, plans };
}

function buildPlanRound(
  id: string,
  roundIndex: number,
  value: EvaluatedPlan | undefined,
  planById: ReadonlyMap<string, RoundSourcePlan>,
  source: DelegationReviewRoundsSource,
  computedAt: number,
): DelegationReviewPlanRound | null {
  const plan = planById.get(id);
  if (!plan || !value) return null;
  const summary = summaryProjection(
    plan,
    source.workers.get(id) ?? null,
    computedAt,
  );
  return {
    planId: id,
    roundIndex: roundIndex + 1,
    status: value.status,
    executionStatus: value.executionStatus,
    summaryStatus: summary.status,
    summary: summary.result?.summary ?? null,
    changedFiles:
      summary.result?.changedFiles.slice(0, RUNTIME_RESULT_FILES_LIMIT) ?? [],
    tests: summary.tests,
    failureReason: summary.result?.error ?? null,
    blockedBy: value.blockedBy,
  };
}
