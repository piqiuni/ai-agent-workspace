import type { ProviderId } from "../../contracts.js";
import type { ProviderRuntimeCapabilityEvidenceV1 } from "./capabilities.js";
import type { DelegationRuntimeState } from "./lifecycle.js";
import type { DelegationRuntimeResult } from "./results.js";

export interface DelegationRuntimeRun {
  executionId: string;
  userId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  state: DelegationRuntimeState;
  revision: number;
  cancelEpoch: number;
  nativeRunId: string | null;
  adapterVersion: string | null;
  capabilityEvidence: ProviderRuntimeCapabilityEvidenceV1 | null;
  result: DelegationRuntimeResult | null;
  errorCode: string | null;
  error: string | null;
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DelegationRuntimeInsert {
  executionId: string;
  userId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  adapterVersion: string | null;
  capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1;
  cancelEpoch?: number;
  now?: number;
}

export interface DelegationRuntimeTransitionPatch {
  nativeRunId?: string | null;
  adapterVersion?: string | null;
  result?: DelegationRuntimeResult | null;
  errorCode?: string | null;
  error?: string | null;
  cancelEpoch?: number;
  startedAt?: number | null;
  endedAt?: number | null;
}

export interface DelegationRuntimeTransition {
  userId: string;
  executionId: string;
  expectedRevision: number;
  expectedStates: DelegationRuntimeState[];
  nextState: DelegationRuntimeState;
  patch?: DelegationRuntimeTransitionPatch;
  now?: number;
}

/**
 * The store must implement CAS transitions: a transition applies only when the
 * persisted revision and state still match the caller's observation. A `null`
 * result means "lost the race", never "retry harder".
 */
export interface DelegationRuntimeStore {
  insert(input: DelegationRuntimeInsert): DelegationRuntimeRun | null;
  get(userId: string, executionId: string): DelegationRuntimeRun | null;
  transition(input: DelegationRuntimeTransition): DelegationRuntimeRun | null;
}
