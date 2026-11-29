import type {
  DelegationCleanup,
  DelegationDiffReceipt,
  DelegationExecutionState,
  DelegationPermission,
  DelegationQueueEntry,
  DelegationQueueState,
  DelegationState,
  ProviderId,
} from '../../../server/src/contracts.js';
import type { DelegationPlanRecord, Host, Workspace } from './api';
import { shortId } from './format';

export interface DelegationReviewPlan {
  delegationId: string;
  status: DelegationState;
  permission: DelegationPermission;
  sourceAgentName: string;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: string;
  targetWorkspaceRoot: string;
  hostLabel: string;
  workspaceLabel: string;
  acceptanceCommands: string[];
  expiresAt: number;
}

export interface DelegationReviewExecution {
  status: DelegationExecutionState | null;
  executor: string | null;
  startedAt: number | null;
  endedAt: number | null;
  errorCode: string | null;
  error: string | null;
}

/**
 * Scheduling posture for one plan. `available: false` means the queue GET did
 * not return this plan, so the state is unknown rather than "ready".
 */
export interface DelegationReviewQueue {
  available: boolean;
  queueState: DelegationQueueState | 'unknown';
  dependsOn: string[];
  blockedByDependencies: string[];
  planStatus: DelegationState | null;
  executionStatus: DelegationExecutionState | null;
}

/**
 * Read-only projection consumed by the delegation review dialog.
 *
 * `readOnly` is a literal so a future caller cannot accidentally reuse this
 * model as a write or merge authorization.
 */
export interface DelegationReviewView {
  readOnly: true;
  plan: DelegationReviewPlan;
  execution: DelegationReviewExecution;
  queue: DelegationReviewQueue;
  receipt: DelegationDiffReceipt | null;
  cleanup: DelegationCleanup | null;
}

export function describeDelegationReview(
  delegation: DelegationPlanRecord,
  execution: DelegationPlanRecord['execution'],
  hosts: Host[],
  workspaces: Workspace[],
  queueEntry: DelegationQueueEntry | null = null,
): DelegationReviewView {
  const host = hosts.find((entry) => entry.id === delegation.targetHostId);
  const workspace = workspaces.find((entry) => entry.id === delegation.targetWorkspaceId);
  return {
    readOnly: true,
    plan: {
      delegationId: delegation.id,
      status: delegation.status,
      permission: delegation.permission,
      sourceAgentName: delegation.sourceAgentName,
      targetProviderId: delegation.targetProviderId,
      targetHostId: delegation.targetHostId,
      targetWorkspaceId: delegation.targetWorkspaceId,
      targetWorkspaceRoot: delegation.targetWorkspaceRoot,
      hostLabel: host
        ? `${host.name} (${host.kind}, ${host.status})`
        : delegation.targetHostId,
      workspaceLabel: workspace
        ? `${workspace.cwd}${workspace.branch ? ` [${workspace.branch}]` : ''}`
        : delegation.targetWorkspaceId,
      acceptanceCommands: delegation.acceptanceCommands,
      expiresAt: delegation.expiresAt,
    },
    execution: {
      status: execution?.status ?? null,
      executor: execution?.executor ?? null,
      startedAt: execution?.startedAt ?? null,
      endedAt: execution?.endedAt ?? null,
      errorCode: execution?.errorCode ?? null,
      error: execution?.error ?? null,
    },
    queue: {
      available: queueEntry !== null,
      queueState: queueEntry?.queueState ?? 'unknown',
      dependsOn: queueEntry?.dependsOn ?? delegation.dependsOn,
      blockedByDependencies: queueEntry?.blockedByDependencies ?? [],
      planStatus: queueEntry?.planStatus ?? null,
      executionStatus: queueEntry?.executionStatus ?? null,
    },
    receipt: execution?.receipt ?? null,
    cleanup: execution?.cleanup ?? null,
  };
}

/** Stable dependency IDs shortened for layout; the full ID stays on the plan. */
export function dependencyLabel(ids: string[], length = 8): string {
  if (ids.length === 0) return 'none';
  return ids.map((id) => shortId(id, length)).join(', ');
}

export function receiptCommitLabel(receipt: DelegationDiffReceipt | null): string {
  return receipt ? receipt.baseCommit.slice(0, 12) : '';
}
