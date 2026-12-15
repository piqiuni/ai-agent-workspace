import type { DelegationApplyPreflight } from '../../../../../server/src/delegationApply.js';
import type { DelegationReview as ServerDelegationReview } from '../../../../../server/src/contracts.js';
import type {
  DelegationDispatchIntent,
  DelegationExecution,
  DelegationPermission,
  DelegationPlan,
  DelegationQueueProjection,
  ProviderId,
} from '../../../../../server/src/contracts.js';
import type { DelegationRuntimeState } from '../../../../../server/src/delegationRuntime.js';
import type {
  DelegationReviewRoundBlockedBy,
  DelegationReviewRoundState,
  DelegationReviewRoundsProjection,
  DelegationReviewSummaryStatus,
} from '../../../../../server/src/delegationReviewRoundsContract.js';
import type {
  DelegationRoundAggregation,
  DelegationRoundAggregationPlanItem,
  DelegationRoundAggregationReinjection,
  DelegationRoundAggregationStatus,
  DelegationRoundBudget,
  DelegationRoundControllerSnapshot,
  DelegationRoundControllerState,
  DelegationRoundControllerTerminalState,
  DelegationRoundReinjectionStatus,
  RoundPlanDispatchSkipped,
  RoundPlanDispatchSuccess,
} from '../../../../../server/src/delegation/roundControllerContract.js';
import type {
  DelegationBatchCreateInput,
  DelegationBatchPlanReceipt,
  DelegationBatchResponse,
  DelegationBatchReviewReceipt,
  DelegationBatchStepInput,
  DelegationBatchStepReceipt,
} from '../../../../../server/src/delegationBatchContract.js';

export type {
  DelegationRoundAggregation,
  DelegationRoundAggregationPlanItem,
  DelegationRoundAggregationReinjection,
  DelegationRoundAggregationStatus,
  DelegationRoundBudget,
  DelegationRoundControllerSnapshot,
  DelegationRoundControllerState,
  DelegationRoundControllerTerminalState,
  DelegationRoundReinjectionStatus,
  RoundPlanDispatchSkipped,
  RoundPlanDispatchSuccess,
  DelegationBatchCreateInput,
  DelegationBatchPlanReceipt,
  DelegationBatchResponse,
  DelegationBatchReviewReceipt,
  DelegationBatchStepInput,
  DelegationBatchStepReceipt,
};

export interface DelegationPlanRecord extends DelegationPlan {
  execution: DelegationExecution | null;
}

export interface DelegationsResponse {
  delegations: DelegationPlanRecord[];
}

export interface DelegationResponse {
  delegation: DelegationPlanRecord;
}

export type DelegationRoundStatus = DelegationReviewRoundState;

export interface DelegationReviewRoundItem {
  index: number;
  status: DelegationRoundStatus;
  planIds: string[];
  blockedBy: Array<string | DelegationReviewRoundBlockedBy>;
}

/**
 * Read-only round frontier for a bounded plan review. The older contract only
 * exposes `limit`, `completed` and `execution`; newer servers may add `current`
 * and the per-frontier `items` list.
 */
export interface DelegationReviewRounds {
  limit: number;
  completed: number;
  current?: number | null;
  items?: DelegationReviewRoundItem[];
  execution?: 'blocked' | DelegationRoundControllerState;
}

/** Main-Agent aggregation summary returned with the review projection. */
export interface DelegationReviewSummary {
  status: DelegationReviewSummaryStatus;
  text?: string | null;
  changedFiles?: string[] | string | null;
  tests?: string | string[] | null;
  failureReason?: string | null;
}

export type DelegationReview = Omit<ServerDelegationReview, 'rounds' | 'roundProjection' | 'controller'> & {
  rounds: DelegationReviewRounds;
  summary?: DelegationReviewSummary;
  roundProjection?: DelegationReviewRoundsProjection;
  controller?: DelegationRoundControllerSnapshot;
};

export interface DelegationReviewsResponse {
  reviews: DelegationReview[];
}

export interface DelegationReviewControllerResponse {
  review: DelegationReview;
  controller: DelegationRoundControllerSnapshot;
  aggregation: DelegationRoundAggregation;
}

export interface AdvanceDelegationReviewControllerInput {
  confirm: true;
  budget?: Partial<DelegationRoundBudget>;
}

export interface DelegationReviewControllerAdvanceResponse {
  review: DelegationReview;
  controller: DelegationRoundControllerSnapshot;
  dispatched: RoundPlanDispatchSuccess[];
  skipped: RoundPlanDispatchSkipped[];
}

export interface DelegationReviewControllerCancelResponse {
  review: DelegationReview;
  controller: DelegationRoundControllerSnapshot;
}

export interface AggregateDelegationReviewControllerInput {
  reinject?: boolean;
}

export interface DelegationReviewControllerAggregateResponse {
  review: DelegationReview;
  controller: DelegationRoundControllerSnapshot;
  aggregation: DelegationRoundAggregation;
}

/**
 * Records a review-only delegation plan. The target Workspace must already
 * have a verified root mapping on the target Host.
 */
export interface CreateDelegationInput {
  sourceAgentId: string;
  /** Optional main conversation binding for summary reinjection and cost attribution. */
  sourceHostId?: string;
  sourceSessionId?: string;
  target: {
    providerId: ProviderId;
    hostId: string;
    workspaceId: string;
  };
  taskPrompt: string;
  permission: DelegationPermission;
  acceptanceProfiles?: string[];
  acceptanceCommands?: string[];
  timeoutSeconds?: number;
  dependsOn?: string[];
}

export interface DelegationExecutionResponse {
  execution: DelegationExecution;
}

export interface DelegationApplyPreflightResponse {
  preflight: DelegationApplyPreflight;
}

export interface DelegationRuntimeExecution {
  executionId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  state: DelegationRuntimeState;
  revision: number;
  cancelEpoch: number;
  nativeRunId: string | null;
  adapterVersion: string | null;
  result: {
    summary: string | null;
    changedFiles: string[];
    artifactRefs: string[];
    errorCode: string | null;
    error: string | null;
    collectedAt: number;
  } | null;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DelegationRuntimeResponse {
  execution: DelegationRuntimeExecution | null;
}

export interface DelegationQueueResponse {
  queue: DelegationQueueProjection;
}

export interface DelegationScheduleEntry {
  delegationId: string;
  decision: 'admitted' | 'deferred';
  reason: string;
  ownerAgentId: string;
  ownerAgentName: string;
  targetHostId: string;
  targetWorkspaceId: string;
  conflictGroup: string | null;
  owner: string | null;
  timeoutSeconds: number;
  createdAt: number;
  expiresAt: number;
  acceptanceProfiles: Array<{ id: string; version: string | null; status: 'recorded' | 'unsupported' }>;
  acceptanceExecution: 'blocked';
  execution: 'not_started';
}

export interface DelegationScheduleResponse {
  revision: string;
  computedAt: number;
  policy: {
    model: string;
    reasoning: string;
    deepseek: 'forbidden';
    execution: 'projection_only';
  };
  admission: {
    limits: {
      maxParallel: number;
      maxPerHost: number;
      maxPerWorkspace: number;
    };
  };
  tasks: DelegationScheduleEntry[];
}

export interface DelegationScheduleIntentPreparationResponse {
  revision: 'subagent-scheduler-v1';
  selected: string[];
  admitted: string[];
  created: Array<{
    delegationId: string;
    status: DelegationDispatchIntent['status'];
    blockers: string[];
    confirmedAt: number | null;
    canceledAt: number | null;
    createdAt: number;
    updatedAt: number;
  }>;
  deferred: Array<{ delegationId: string; reason: string }>;
}

/**
 * Read-only posture for one persisted dispatch intent. `currentState` is
 * recomputed by the server on every read; it is not a dispatch command.
 */
export interface DelegationDispatchIntentResponse {
  intent: DelegationDispatchIntent;
}

export interface DelegationScheduleIntentConfirmationResponse {
  revision: 'subagent-scheduler-v1';
  dispatchAuthority: 'none';
  intents: Array<{
    delegationId: string;
    status: DelegationDispatchIntent['status'];
    confirmedAt: number | null;
    canceledAt: number | null;
  }>;
}
