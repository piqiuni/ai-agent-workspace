import type {
  DelegationQueueExecutionStatus,
  DelegationReviewState,
} from "./contracts.js";
import type {
  DelegationRuntimeResult,
  DelegationRuntimeState,
} from "./delegationRuntime.js";
import type { CodexWorkerSummaryReturn } from "./delegationWorkerSummaryReturnContract.js";
import type { WorkerResultDocument } from "./delegationWorkerResult.js";

export const DELEGATION_REVIEW_PROJECTION_STATES = [
  "pending_confirmation",
  "confirmed",
  "round_ready",
  "blocked",
] as const;
export type DelegationReviewProjectionState =
  (typeof DELEGATION_REVIEW_PROJECTION_STATES)[number];

export const DELEGATION_REVIEW_ROUND_STATES = [
  "ready",
  "observing",
  "complete",
  "blocked",
] as const;
export type DelegationReviewRoundState =
  (typeof DELEGATION_REVIEW_ROUND_STATES)[number];

export type DelegationReviewRoundBlockReason =
  | "plan_canceled"
  | "plan_expired"
  | "review_canceled"
  | "runtime_failed"
  | "runtime_canceled"
  | "runtime_outcome_unknown"
  | "dependency_missing"
  | "dependency_canceled"
  | "dependency_expired"
  | "dependency_failed"
  | "dependency_outcome_unknown"
  | "dependency_blocked"
  | "dependency_cycle";

export type DelegationReviewSummaryStatus =
  | "available"
  | "unavailable"
  | "blocked"
  | "not_generated";

export interface DelegationReviewRoundBlockedBy {
  planId: string;
  reason: DelegationReviewRoundBlockReason;
}

export interface DelegationReviewRound {
  index: number;
  status: DelegationReviewRoundState;
  planIds: string[];
  blockedBy: DelegationReviewRoundBlockedBy[];
}

export interface DelegationReviewPlanRound {
  planId: string;
  roundIndex: number | null;
  status: DelegationReviewRoundState;
  executionStatus: DelegationQueueExecutionStatus | null;
  summaryStatus: DelegationReviewSummaryStatus;
  summary: string | null;
  changedFiles: string[];
  tests: string[];
  failureReason: string | null;
  blockedBy: DelegationReviewRoundBlockedBy | null;
}

export interface DelegationReviewRoundsProjection {
  computedAt: number;
  state: DelegationReviewProjectionState;
  rounds: DelegationReviewRound[];
  plans: DelegationReviewPlanRound[];
}

/**
 * Minimal persisted evidence consumed by the read-only rounds projection.
 * Callers choose the latest run for each delegation; this module never reads
 * another Host, transcript, or source conversation.
 */
export interface DelegationReviewWorkerEvidence {
  delegationId: string;
  executionId: string;
  state: DelegationRuntimeState;
  result: DelegationRuntimeResult | null;
  summaryReturn: CodexWorkerSummaryReturn | null;
  workerResult: WorkerResultDocument | null;
}

export interface DelegationReviewRoundsSource {
  review: {
    status: DelegationReviewState;
    planIds: string[];
    maxRounds: number;
  };
  plans: Array<{
    id: string;
    status: "planned" | "canceled" | "expired";
    dependsOn: string[];
    expiresAt: number;
    sourceHostId: string | null;
    sourceSessionId: string | null;
  }>;
  executionStatuses: ReadonlyMap<string, DelegationQueueExecutionStatus | null>;
  workers: ReadonlyMap<string, DelegationReviewWorkerEvidence>;
  computedAt?: number;
}
