import type {
  DelegationPlan,
  DelegationQueueExecutionStatus,
  ProviderId,
} from "../contracts.js";
import type { DelegationDispatchEvaluation } from "../delegationDispatch.js";
import type {
  DelegationReviewRoundsProjection,
  DelegationReviewSummaryStatus,
} from "../delegationReviewRoundsContract.js";
import {
  MAX_DELEGATION_REVIEW_PLANS,
  MAX_DELEGATION_REVIEW_ROUNDS,
} from "../delegationReviews.js";
import type {
  DelegationRuntimeState,
  ProviderRuntimeCapabilityEvidenceV1,
} from "../delegationRuntime.js";

export const DELEGATION_ROUND_CONTROLLER_STATES = [
  "idle",
  "advancing",
  "observing",
  "completed",
  "blocked",
  "budget_exhausted",
  "canceled",
  "disconnected",
  "outcome_unknown",
] as const;
export type DelegationRoundControllerState =
  (typeof DELEGATION_ROUND_CONTROLLER_STATES)[number];

export const DELEGATION_ROUND_CONTROLLER_TERMINAL_STATES = [
  "completed",
  "blocked",
  "budget_exhausted",
  "canceled",
  "disconnected",
  "outcome_unknown",
] as const;
export type DelegationRoundControllerTerminalState =
  (typeof DELEGATION_ROUND_CONTROLLER_TERMINAL_STATES)[number];

const TERMINAL_STATE_SET = new Set<string>(
  DELEGATION_ROUND_CONTROLLER_TERMINAL_STATES,
);

export function isTerminalRoundControllerState(
  state: string,
): state is DelegationRoundControllerTerminalState {
  return TERMINAL_STATE_SET.has(state);
}

export const ROUND_BUDGET_LIMITS = {
  maxRounds: { min: 1, max: MAX_DELEGATION_REVIEW_ROUNDS },
  maxDispatches: { min: 1, max: MAX_DELEGATION_REVIEW_PLANS },
  maxParallel: { min: 1, max: 4 },
  maxTokens: { min: 1_000, max: 10_000_000 },
  maxWallMs: { min: 1_000, max: 86_400_000 },
} as const;

export const DEFAULT_ROUND_BUDGET_PARALLEL = 2;
export const DEFAULT_ROUND_BUDGET_TOKENS = 200_000;
export const DEFAULT_ROUND_BUDGET_WALL_MS = 30 * 60_000;
export const ROUND_AGGREGATION_MAX_BYTES = 8 * 1024;

export interface DelegationRoundBudget {
  maxRounds: number;
  maxDispatches: number;
  maxParallel: number;
  maxTokens: number;
  maxWallMs: number;
}

export class DelegationRoundControllerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DelegationRoundControllerError";
  }
}

export type DelegationRoundAggregationStatus =
  | "complete"
  | "partial_blocked"
  | "incomplete"
  | "blocked";

export type DelegationRoundReinjectionStatus =
  | "not_requested"
  | "injected"
  | "duplicate"
  | "blocked"
  | "outcome_unknown";

export interface DelegationRoundAggregationPlanItem {
  planId: string;
  roundIndex: number | null;
  summaryStatus: DelegationReviewSummaryStatus;
  executionStatus: DelegationQueueExecutionStatus | null;
  included: boolean;
  reason: string | null;
  summary: string | null;
  changedFiles: string[];
  tests: string[];
  tokensUsed: number | null;
}

export interface DelegationRoundAggregationReinjection {
  status: DelegationRoundReinjectionStatus;
  sourceHostId: string | null;
  sourceSessionId: string | null;
  clientMessageId: string | null;
  ackMode: "start" | "queue" | null;
  turnId: string | null;
  errorCode: string | null;
  error: string | null;
  attemptedAt: number | null;
}

export interface DelegationRoundAggregation {
  reviewId: string;
  status: DelegationRoundAggregationStatus;
  digest: string;
  generatedAt: number;
  boundedBytes: number;
  truncated: boolean;
  summaryText: string;
  includedPlanIds: string[];
  incompletePlanIds: string[];
  incompleteReasons: Record<string, string>;
  sourceHostId: string | null;
  sourceSessionId: string | null;
  plans: DelegationRoundAggregationPlanItem[];
  reinjection: DelegationRoundAggregationReinjection;
}

export interface DelegationRoundControllerSnapshot {
  reviewId: string;
  state: DelegationRoundControllerState;
  revision: number;
  currentRound: number;
  completedRounds: number;
  dispatchesUsed: number;
  tokensUsed: number;
  budget: DelegationRoundBudget;
  activeExecutionIds: string[];
  terminalReasonCode: string | null;
  terminalReason: string | null;
  lastAggregationDigest: string | null;
  lastAggregationStatus: DelegationRoundAggregationStatus | null;
  reinjectedDigest: string | null;
  reinjectedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoundPlanDispatchSuccess {
  ok: true;
  planId: string;
  executionId: string;
  state: DelegationRuntimeState;
}

export interface RoundPlanDispatchSkipped {
  ok: false;
  planId: string;
  code: string;
  reason: string;
  terminalState?: "blocked" | "disconnected" | "outcome_unknown";
}

export type RoundPlanDispatchOutcome =
  | RoundPlanDispatchSuccess
  | RoundPlanDispatchSkipped;

export interface RoundPlanCancelOutcome {
  planId: string;
  executionId: string;
  state: DelegationRuntimeState;
  confirmed: boolean;
  errorCode: string | null;
  error: string | null;
}

export interface RoundCapabilityReadOptions {
  now?: number;
  ttlMs?: number;
  expectedConfigVersion?: number;
  expectedConnectionEpoch?: string;
}

export type RoundCapabilityEvidenceReader = (
  userId: string,
  hostId: string,
  providerId: ProviderId,
  options?: RoundCapabilityReadOptions,
) => ProviderRuntimeCapabilityEvidenceV1 | null;

export type RoundControllerPlan = Pick<
  DelegationPlan,
  | "id"
  | "sourceHostId"
  | "sourceSessionId"
  | "targetProviderId"
  | "targetHostId"
  | "targetWorkspaceId"
  | "targetWorkspaceRoot"
  | "taskPrompt"
  | "permission"
  | "dependsOn"
  | "status"
  | "expiresAt"
>;

export interface RoundPlanDispatcher {
  dispatchPlan(input: {
    userId: string;
    reviewId: string;
    plan: RoundControllerPlan;
    now: number;
  }): Promise<RoundPlanDispatchOutcome>;
  cancelExecution(input: {
    userId: string;
    planId: string;
    executionId: string;
    now: number;
  }): Promise<RoundPlanCancelOutcome>;
}

export type RoundSessionInjector = (
  userId: string,
  hostId: string,
  sessionId: string,
  text: string,
  options?: { clientMessageId?: string },
) => Promise<{ mode: "start" | "queue"; turnId: string | null }>;

export interface RoundControllerPorts {
  now?: () => number;
  dispatcher?: RoundPlanDispatcher;
  readCapabilityEvidence?: RoundCapabilityEvidenceReader;
  evaluateDispatch?: (
    userId: string,
    delegationId: string,
    now?: number,
  ) => Promise<DelegationDispatchEvaluation>;
  injectSummary?: RoundSessionInjector;
  isHostDisconnected?: (userId: string, hostId: string) => boolean;
}

export interface RoundControllerAdvanceResult {
  controller: DelegationRoundControllerSnapshot;
  dispatched: RoundPlanDispatchSuccess[];
  skipped: RoundPlanDispatchSkipped[];
  projection: DelegationReviewRoundsProjection;
}

export interface RoundControllerCancelResult {
  controller: DelegationRoundControllerSnapshot;
  canceledExecutions: RoundPlanCancelOutcome[];
  projection: DelegationReviewRoundsProjection;
}

export interface RoundControllerAggregateResult {
  controller: DelegationRoundControllerSnapshot;
  aggregation: DelegationRoundAggregation;
  projection: DelegationReviewRoundsProjection;
}

const ALLOWED_BUDGET_KEYS = new Set<string>([
  "maxRounds",
  "maxDispatches",
  "maxParallel",
  "maxTokens",
  "maxWallMs",
]);

function boundedReviewRounds(reviewMaxRounds: number): number {
  return Math.min(
    ROUND_BUDGET_LIMITS.maxRounds.max,
    Math.max(ROUND_BUDGET_LIMITS.maxRounds.min, Math.trunc(reviewMaxRounds)),
  );
}

function defaultDispatches(planCount: number): number {
  return Math.min(
    ROUND_BUDGET_LIMITS.maxDispatches.max,
    Math.max(ROUND_BUDGET_LIMITS.maxDispatches.min, Math.trunc(planCount)),
  );
}

function assertBoundedInteger(
  field: keyof typeof ROUND_BUDGET_LIMITS,
  value: unknown,
  hardMax?: number,
): number {
  const { min, max } = ROUND_BUDGET_LIMITS[field];
  const effectiveMax = hardMax === undefined ? max : Math.min(max, hardMax);
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > effectiveMax
  ) {
    throw new DelegationRoundControllerError(
      400,
      "validation_failed",
      `budget.${field} must be an integer between ${min} and ${effectiveMax}`,
    );
  }
  return value;
}

export function defaultRoundBudget(
  reviewMaxRounds: number,
  planCount: number,
): DelegationRoundBudget {
  return {
    maxRounds: boundedReviewRounds(reviewMaxRounds),
    maxDispatches: defaultDispatches(planCount),
    maxParallel: DEFAULT_ROUND_BUDGET_PARALLEL,
    maxTokens: DEFAULT_ROUND_BUDGET_TOKENS,
    maxWallMs: DEFAULT_ROUND_BUDGET_WALL_MS,
  };
}

export function normalizeRoundBudget(
  reviewMaxRounds: number,
  planCount: number,
  override?: unknown,
): DelegationRoundBudget {
  const base = defaultRoundBudget(reviewMaxRounds, planCount);
  if (override === undefined) return base;
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    throw new DelegationRoundControllerError(
      400,
      "validation_failed",
      "budget must be an object",
    );
  }
  const record = override as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) => !ALLOWED_BUDGET_KEYS.has(key),
  );
  if (unknownKeys.length > 0) {
    throw new DelegationRoundControllerError(
      400,
      "validation_failed",
      `unsupported budget fields: ${unknownKeys.join(", ")}`,
    );
  }
  return {
    maxRounds:
      record.maxRounds === undefined
        ? base.maxRounds
        : assertBoundedInteger("maxRounds", record.maxRounds, base.maxRounds),
    maxDispatches:
      record.maxDispatches === undefined
        ? base.maxDispatches
        : assertBoundedInteger("maxDispatches", record.maxDispatches),
    maxParallel:
      record.maxParallel === undefined
        ? base.maxParallel
        : assertBoundedInteger("maxParallel", record.maxParallel),
    maxTokens:
      record.maxTokens === undefined
        ? base.maxTokens
        : assertBoundedInteger("maxTokens", record.maxTokens),
    maxWallMs:
      record.maxWallMs === undefined
        ? base.maxWallMs
        : assertBoundedInteger("maxWallMs", record.maxWallMs),
  };
}
