import type {
  DelegationPermission,
  DelegationQueueExecutionStatus,
  DelegationState,
  ProviderId,
} from "./contracts.js";
import {
  delegationExecutionReservesCapacity,
  projectDelegationQueue,
} from "./delegationQueue.js";

export interface DelegationWorkerSchedulePlan {
  id: string;
  dependsOn: string[];
  status: DelegationState;
  expiresAt: number;
  targetProviderId: ProviderId;
  targetHostId: string;
  targetWorkspaceId: string;
  permission: DelegationPermission;
  createdAt: number;
}

export interface DelegationWorkerScheduleExecution {
  delegationId: string;
  status: DelegationQueueExecutionStatus;
}

export interface DelegationWorkerScheduleActiveWorker {
  delegationId: string;
  hostId: string;
  workspaceId: string;
}

export interface DelegationWorkerScheduleInput {
  plans: DelegationWorkerSchedulePlan[];
  /** Latest merged legacy/runtime execution state for each delegation. */
  executions: DelegationWorkerScheduleExecution[];
  activeWorkers: DelegationWorkerScheduleActiveWorker[];
  /** A missing set means the caller already filtered dispatch authorization. */
  dispatchConfirmedIds?: ReadonlySet<string>;
  maxWorkers: number;
  now?: number;
}

export interface DelegationWorkerScheduleCandidate {
  delegationId: string;
  targetHostId: string;
  targetWorkspaceId: string;
  createdAt: number;
}

interface Scope {
  hostId: string;
  workspaceId: string;
}

function startablePlan(
  plan: DelegationWorkerSchedulePlan,
  now: number,
): boolean {
  return (
    plan.status === "planned" &&
    plan.targetProviderId === "codex" &&
    plan.permission !== "readonly" &&
    plan.expiresAt > now
  );
}

function compareCandidates(
  left: DelegationWorkerSchedulePlan,
  right: DelegationWorkerSchedulePlan,
): number {
  return left.createdAt - right.createdAt || left.id.localeCompare(right.id);
}

/**
 * Select a bounded, deterministic dispatch wave for the continuous Worker
 * supervisor.
 *
 * Dependency terminality is delegated to `projectDelegationQueue`: succeeded,
 * failed, canceled and completed_with_diff executions are terminal, as are
 * canceled/expired plans. Active and outcome_unknown executions are not
 * terminal and always block dependents; there is no cancellation override.
 *
 * Existing active/unknown execution scopes count as occupied so a wave cannot
 * overcommit a Host or Workspace that the persistence layer already reserved.
 */
export function scheduleDelegationWorkers(
  input: DelegationWorkerScheduleInput,
): DelegationWorkerScheduleCandidate[] {
  const now = input.now ?? Date.now();
  const maxWorkers =
    Number.isSafeInteger(input.maxWorkers) && input.maxWorkers > 0
      ? input.maxWorkers
      : 0;
  if (maxWorkers === 0) return [];

  const plans = [...input.plans];
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  const statuses = new Map(
    input.executions.map((execution) => [
      execution.delegationId,
      execution.status,
    ]),
  );
  const queue = projectDelegationQueue(plans, statuses, now);
  const queueById = new Map(
    queue.entries.map((entry) => [entry.delegationId, entry]),
  );

  // Seed occupancy from executions already persisted or live. Unknown runs stay
  // conservative: they consume a slot and a conflict scope until explicitly
  // resolved, but are never treated as a successful dependency.
  const occupied = new Set<string>();
  const occupiedHosts = new Set<string>();
  const occupiedWorkspaces = new Set<string>();
  const occupy = (delegationId: string, scope: Scope | null): void => {
    occupied.add(delegationId);
    if (!scope) return;
    occupiedHosts.add(scope.hostId);
    occupiedWorkspaces.add(scope.workspaceId);
  };

  for (const [delegationId, status] of statuses) {
    if (!delegationExecutionReservesCapacity(status)) continue;
    const plan = planById.get(delegationId);
    occupy(
      delegationId,
      plan
        ? {
            hostId: plan.targetHostId,
            workspaceId: plan.targetWorkspaceId,
          }
        : null,
    );
  }
  for (const worker of input.activeWorkers) {
    occupy(worker.delegationId, {
      hostId: worker.hostId,
      workspaceId: worker.workspaceId,
    });
  }

  if (occupied.size >= maxWorkers) return [];

  const ordered = plans
    .filter((plan) => {
      if (!startablePlan(plan, now)) return false;
      if (
        input.dispatchConfirmedIds &&
        !input.dispatchConfirmedIds.has(plan.id)
      ) {
        return false;
      }
      if (statuses.has(plan.id) || occupied.has(plan.id)) return false;
      return queueById.get(plan.id)?.queueState === "ready";
    })
    .sort(compareCandidates);

  const candidates: DelegationWorkerScheduleCandidate[] = [];
  for (const plan of ordered) {
    if (occupied.size >= maxWorkers) break;
    // One new start per Host and Workspace per wave. This is intentionally
    // stricter than the persisted Host limit so a wave cannot self-conflict.
    if (
      occupiedHosts.has(plan.targetHostId) ||
      occupiedWorkspaces.has(plan.targetWorkspaceId)
    ) {
      continue;
    }
    candidates.push({
      delegationId: plan.id,
      targetHostId: plan.targetHostId,
      targetWorkspaceId: plan.targetWorkspaceId,
      createdAt: plan.createdAt,
    });
    occupy(plan.id, {
      hostId: plan.targetHostId,
      workspaceId: plan.targetWorkspaceId,
    });
  }
  return candidates;
}
