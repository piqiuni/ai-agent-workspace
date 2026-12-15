import crypto from "node:crypto";
import {
  DELEGATION_BATCH_STEP_ID_RE,
  MAX_DELEGATION_BATCH_STEPS,
  MIN_DELEGATION_BATCH_STEPS,
} from "./delegationBatchContract.js";
import {
  DelegationPlanError,
  createDelegationPlan,
} from "./delegationPlanCreation.js";
import {
  getDelegation,
  insertDelegationReview,
  listAgents,
  type DelegationReviewRow,
  type DelegationRow,
} from "./db.js";
import { inImmediateTransaction } from "./db/core.js";
import {
  MAX_DELEGATION_REVIEW_PLANS,
  MAX_DELEGATION_REVIEW_ROUNDS,
} from "./delegationReviews.js";
import { MAX_DELEGATION_DEPENDENCIES } from "./delegationQueue.js";

export interface DelegationBatchCreationInput {
  userId: string;
  sourceAgentId: string;
  sourceHostId?: string | null;
  sourceSessionId?: string | null;
  body: Record<string, unknown>;
}

interface PreparedBatchStep {
  stepId: string;
  dependsOnStepIds: string[];
  raw: Record<string, unknown>;
}

export interface DelegationBatchCreationResult {
  review: DelegationReviewRow;
  plans: DelegationRow[];
  stepPlanIds: Array<{ stepId: string; planId: string }>;
}

function fail(status: number, code: string, message: string): never {
  throw new DelegationPlanError(status, code, message);
}

function optionalId(value: unknown, maximum: number): string | null {
  const id = String(value ?? "").trim();
  return id.length > 0 && id.length <= maximum && !/[\u0000-\u001f]/.test(id)
    ? id
    : null;
}

function preparedSteps(body: Record<string, unknown>): PreparedBatchStep[] {
  const rawSteps = body.steps;
  if (
    !Array.isArray(rawSteps) ||
    rawSteps.length < MIN_DELEGATION_BATCH_STEPS ||
    rawSteps.length > MAX_DELEGATION_BATCH_STEPS ||
    rawSteps.length > MAX_DELEGATION_REVIEW_PLANS
  ) {
    fail(
      400,
      "validation_failed",
      `steps must contain ${MIN_DELEGATION_BATCH_STEPS}-${MAX_DELEGATION_BATCH_STEPS} prepared steps`,
    );
  }

  const steps: PreparedBatchStep[] = [];
  const seen = new Set<string>();
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(400, "validation_failed", "each prepared step must be an object");
    }
    const raw = entry as Record<string, unknown>;
    const stepId = typeof raw.stepId === "string" ? raw.stepId.trim() : "";
    if (!DELEGATION_BATCH_STEP_ID_RE.test(stepId)) {
      fail(400, "validation_failed", "stepId must match lowercase letters, digits, _ or -");
    }
    if (seen.has(stepId)) {
      fail(400, "duplicate_step_id", `stepId ${stepId} is listed more than once`);
    }
    seen.add(stepId);
    if (typeof raw.taskText !== "string" || !raw.taskText.trim()) {
      fail(400, "validation_failed", `step ${stepId} requires taskText`);
    }
    const rawDependencies = raw.dependsOnStepIds ?? [];
    if (
      !Array.isArray(rawDependencies) ||
      rawDependencies.length > MAX_DELEGATION_DEPENDENCIES
    ) {
      fail(400, "validation_failed", `step ${stepId} has invalid dependencies`);
    }
    const dependencies: string[] = [];
    for (const dependency of rawDependencies) {
      const dependencyId = typeof dependency === "string" ? dependency.trim() : "";
      if (!DELEGATION_BATCH_STEP_ID_RE.test(dependencyId)) {
        fail(400, "validation_failed", `step ${stepId} has an invalid dependency`);
      }
      if (dependencies.includes(dependencyId)) {
        fail(400, "dependency_duplicate", `step ${stepId} repeats dependency ${dependencyId}`);
      }
      dependencies.push(dependencyId);
    }
    steps.push({ stepId, dependsOnStepIds: dependencies, raw });
  }

  for (const step of steps) {
    for (const dependency of step.dependsOnStepIds) {
      if (!seen.has(dependency)) {
        fail(
          400,
          "unknown_step_dependency",
          `step ${step.stepId} depends on unknown step ${dependency}`,
        );
      }
    }
  }
  return steps;
}

/** Dependencies must be inserted first; a cycle leaves the whole batch invalid. */
function topologicalSteps(steps: PreparedBatchStep[]): PreparedBatchStep[] {
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const state = new Map<string, 0 | 1 | 2>();
  const output: PreparedBatchStep[] = [];
  const visit = (step: PreparedBatchStep): void => {
    const current = state.get(step.stepId) ?? 0;
    if (current === 1) {
      fail(409, "dependency_cycle", "delegation preset dependencies form a cycle");
    }
    if (current === 2) return;
    state.set(step.stepId, 1);
    for (const dependencyId of step.dependsOnStepIds) {
      visit(byId.get(dependencyId)!);
    }
    state.set(step.stepId, 2);
    output.push(step);
  };
  for (const step of steps) visit(step);
  return output;
}

function dependencyRounds(steps: PreparedBatchStep[]): number {
  const byId = new Map(steps.map((step) => [step.stepId, step]));
  const memo = new Map<string, number>();
  const depth = (stepId: string): number => {
    const cached = memo.get(stepId);
    if (cached !== undefined) return cached;
    const step = byId.get(stepId);
    const value = step
      ? 1 + Math.max(0, ...step.dependsOnStepIds.map((dependency) => depth(dependency)))
      : 0;
    memo.set(stepId, value);
    return value;
  };
  return Math.max(1, ...steps.map((step) => depth(step.stepId)));
}

export function createDelegationBatch(
  input: DelegationBatchCreationInput,
): DelegationBatchCreationResult {
  const steps = preparedSteps(input.body);
  const ordered = topologicalSteps(steps);
  const requiredRounds = dependencyRounds(steps);
  if (requiredRounds > MAX_DELEGATION_REVIEW_ROUNDS) {
    fail(
      400,
      "dependency_depth_exceeded",
      `preset dependencies exceed ${MAX_DELEGATION_REVIEW_ROUNDS} rounds`,
    );
  }

  const maxRounds =
    input.body.maxRounds === undefined ? 3 : Number(input.body.maxRounds);
  if (
    !Number.isInteger(maxRounds) ||
    maxRounds < 1 ||
    maxRounds > MAX_DELEGATION_REVIEW_ROUNDS
  ) {
    fail(
      400,
      "validation_failed",
      `maxRounds must be an integer between 1 and ${MAX_DELEGATION_REVIEW_ROUNDS}`,
    );
  }
  if (maxRounds < requiredRounds) {
    fail(
      400,
      "max_rounds_too_small",
      `maxRounds must cover the preset's ${requiredRounds} dependency rounds`,
    );
  }

  let aggregationAgentId: string | null = null;
  let aggregationAgentName: string | null = null;
  if (input.body.aggregationAgentId !== undefined) {
    aggregationAgentId = optionalId(input.body.aggregationAgentId, 100);
    if (!aggregationAgentId) {
      fail(400, "validation_failed", "aggregationAgentId is invalid");
    }
    const agent = listAgents(input.userId).find((entry) => entry.id === aggregationAgentId);
    if (!agent) fail(404, "not_found", "aggregation agent not found");
    aggregationAgentName = agent.name;
  }

  const planIdByStep = new Map(
    steps.map((step) => [step.stepId, crypto.randomUUID()] as const),
  );
  const review = inImmediateTransaction(() => {
    for (const step of ordered) {
      createDelegationPlan({
        userId: input.userId,
        sourceAgentId: input.sourceAgentId,
        sourceHostId: input.sourceHostId,
        sourceSessionId: input.sourceSessionId,
        delegationId: planIdByStep.get(step.stepId)!,
        body: {
          target: step.raw.target,
          taskPrompt: step.raw.taskText,
          permission: step.raw.permission,
          acceptanceProfiles: step.raw.acceptanceProfiles,
          acceptanceCommands: step.raw.acceptanceCommands,
          timeoutSeconds: step.raw.timeoutSeconds,
          dependsOn: step.dependsOnStepIds.map((stepId) => planIdByStep.get(stepId)!),
        },
      });
    }
    return insertDelegationReview({
      id: crypto.randomUUID(),
      userId: input.userId,
      aggregationAgentId,
      aggregationAgentName,
      maxRounds,
      planIds: steps.map((step) => planIdByStep.get(step.stepId)!),
    });
  });

  return {
    review,
    plans: steps
      .map((step) => getDelegation(input.userId, planIdByStep.get(step.stepId)!))
      .filter((plan): plan is DelegationRow => plan !== null),
    stepPlanIds: steps.map((step) => ({
      stepId: step.stepId,
      planId: planIdByStep.get(step.stepId)!,
    })),
  };
}
