import type {
  DelegationExecution,
  DelegationPermission,
  DelegationPlan,
  DelegationReviewState,
  ProviderId,
} from "./contracts.js";

export const MIN_DELEGATION_BATCH_STEPS = 2;
export const MAX_DELEGATION_BATCH_STEPS = 20;
export const DELEGATION_BATCH_STEP_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface DelegationBatchStepInput {
  stepId: string;
  target: {
    hostId: string;
    workspaceId: string;
    providerId: ProviderId;
  };
  taskText: string;
  permission: DelegationPermission;
  acceptanceProfiles?: string[];
  acceptanceCommands?: string[];
  timeoutSeconds?: number;
  dependsOnStepIds?: string[];
}

export interface DelegationBatchCreateInput {
  sourceAgentId: string;
  sourceHostId?: string | null;
  sourceSessionId?: string | null;
  aggregationAgentId?: string | null;
  maxRounds?: number;
  steps: DelegationBatchStepInput[];
}

export interface DelegationBatchPlanReceipt extends DelegationPlan {
  execution: DelegationExecution | null;
}

export interface DelegationBatchReviewReceipt {
  id: string;
  planIds: string[];
  maxRounds: number;
  status: DelegationReviewState;
  createdAt: number;
  updatedAt: number;
}

export interface DelegationBatchStepReceipt {
  stepId: string;
  planId: string;
}

export interface DelegationBatchResponse {
  review: DelegationBatchReviewReceipt;
  plans: DelegationBatchPlanReceipt[];
  steps: DelegationBatchStepReceipt[];
}
