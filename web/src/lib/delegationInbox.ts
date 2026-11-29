import type {
  DelegationPermission,
  DelegationPlanRecord,
  ProviderId,
} from './api';

export type DelegationInboxStatus = 'failed' | 'completed_with_diff';

export interface DelegationInboxItem {
  /** Delegation identity; one execution record per plan. */
  key: string;
  delegationId: string;
  sourceAgentName: string;
  targetProviderId: ProviderId;
  targetHostId: string;
  permission: DelegationPermission;
  status: DelegationInboxStatus;
  endedAt: number | null;
  updatedAt: number;
  errorCode: string | null;
  error: string | null;
  changedFiles: number;
  baseBranch: string | null;
}

export interface DelegationInbox {
  items: DelegationInboxItem[];
  /** Non-reviewable execution statuses; counted but never rendered. */
  ignoredExecutions: number;
}

/**
 * Read persisted execution results only. Queue posture and current Host
 * connectivity are deliberately not inputs: a finished result stays reviewable
 * even when its Host is offline or the plan has expired.
 */
export function buildDelegationInbox(plans: DelegationPlanRecord[]): DelegationInbox {
  const items: DelegationInboxItem[] = [];
  let ignoredExecutions = 0;

  for (const plan of plans) {
    const execution = plan.execution;
    if (!execution) continue;
    if (execution.status !== 'failed' && execution.status !== 'completed_with_diff') {
      ignoredExecutions += 1;
      continue;
    }
    items.push({
      key: plan.id,
      delegationId: plan.id,
      sourceAgentName: plan.sourceAgentName,
      targetProviderId: plan.targetProviderId,
      targetHostId: plan.targetHostId,
      permission: plan.permission,
      status: execution.status,
      endedAt: execution.endedAt,
      updatedAt: execution.updatedAt,
      errorCode: execution.errorCode,
      error: execution.error,
      changedFiles: execution.receipt?.changedFiles.length ?? 0,
      baseBranch: execution.receipt?.baseBranch ?? null,
    });
  }

  items.sort(
    (a, b) =>
      (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt) ||
      a.delegationId.localeCompare(b.delegationId),
  );
  return { items, ignoredExecutions };
}
