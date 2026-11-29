import type {
  DelegationCleanup,
  DelegationDiffReceipt,
  DelegationExecutionState,
  DelegationPermission,
  DelegationState,
  ProviderId,
} from '../../../server/src/contracts.js';
import type { DelegationPlanRecord, Host, Workspace } from './api';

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
 * Read-only projection consumed by the delegation review dialog.
 *
 * `readOnly` is a literal so a future caller cannot accidentally reuse this
 * model as a write or merge authorization.
 */
export interface DelegationReviewView {
  readOnly: true;
  plan: DelegationReviewPlan;
  execution: DelegationReviewExecution;
  receipt: DelegationDiffReceipt | null;
  cleanup: DelegationCleanup | null;
}

export function describeDelegationReview(
  delegation: DelegationPlanRecord,
  execution: DelegationPlanRecord['execution'],
  hosts: Host[],
  workspaces: Workspace[],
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
    receipt: execution?.receipt ?? null,
    cleanup: execution?.cleanup ?? null,
  };
}

export function receiptCommitLabel(receipt: DelegationDiffReceipt | null): string {
  return receipt ? receipt.baseCommit.slice(0, 12) : '';
}
