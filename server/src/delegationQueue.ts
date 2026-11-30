import {
  DELEGATION_QUEUE_STATES,
  type DelegationQueueExecutionStatus,
  type DelegationPlan,
  type DelegationQueueEntry,
  type DelegationQueueProjection,
  type DelegationQueueState,
} from "./contracts.js";

export const MAX_DELEGATION_DEPENDENCIES = 20;

export type DelegationDependencyErrorCode =
  | "dependency_duplicate"
  | "dependency_not_found"
  | "dependency_cycle";

export interface DelegationDependencyValidation {
  dependsOn: string[];
  error: { code: DelegationDependencyErrorCode; message: string } | null;
}

const TERMINAL_EXECUTION_STATES = new Set<DelegationQueueExecutionStatus>([
  "succeeded",
  "failed",
  "canceled",
  "completed_with_diff",
]);
const CAPACITY_RESERVING_EXECUTION_STATES = new Set<DelegationQueueExecutionStatus>([
  "queued",
  "dispatching",
  "running",
  "cancel_requested",
  "outcome_unknown",
]);

function executionQueueState(
  status: DelegationQueueExecutionStatus | null,
): "active" | "unknown" | "terminal" | null {
  if (!status) return null;
  if (status === "outcome_unknown") return "unknown";
  if (CAPACITY_RESERVING_EXECUTION_STATES.has(status)) return "active";
  if (TERMINAL_EXECUTION_STATES.has(status)) return "terminal";
  return null;
}

export function delegationExecutionReservesCapacity(
  status: DelegationQueueExecutionStatus | null,
): boolean {
  return status !== null && CAPACITY_RESERVING_EXECUTION_STATES.has(status);
}

/** Persisted fields needed for dependency validation and queue projection. */
type DelegationQueueSourcePlan = Pick<
  DelegationPlan,
  "id" | "dependsOn" | "status" | "expiresAt"
>;

function planIsTerminal(plan: DelegationQueueSourcePlan, now: number): boolean {
  return plan.status === "canceled" || plan.status === "expired" || plan.expiresAt <= now;
}

/**
 * Check a proposed dependency list against the current user's plans.
 *
 * A plan that is not in `plans` is treated as missing, so another user's plan
 * and an unknown ID are indistinguishable from this route's perspective.
 */
export function validateDelegationDependencies(
  candidateId: string,
  requested: string[],
  plans: DelegationQueueSourcePlan[],
): DelegationDependencyValidation {
  const seen = new Set<string>();
  for (const dependencyId of requested) {
    if (seen.has(dependencyId)) {
      return {
        dependsOn: requested,
        error: {
          code: "dependency_duplicate",
          message: `dependency ${dependencyId} is listed more than once`,
        },
      };
    }
    seen.add(dependencyId);
  }

  const graph = new Map<string, string[]>();
  for (const plan of plans) graph.set(plan.id, plan.dependsOn);
  graph.set(candidateId, requested);

  for (const dependencyId of requested) {
    if (dependencyId === candidateId) {
      return {
        dependsOn: requested,
        error: {
          code: "dependency_cycle",
          message: "delegation cannot depend on itself",
        },
      };
    }
    if (!graph.has(dependencyId)) {
      return {
        dependsOn: requested,
        error: {
          code: "dependency_not_found",
          message: `delegation dependency ${dependencyId} was not found`,
        },
      };
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const dependencyId of graph.get(id) ?? []) {
      if (visit(dependencyId)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };

  for (const dependencyId of requested) {
    if (visit(dependencyId)) {
      return {
        dependsOn: requested,
        error: {
          code: "dependency_cycle",
          message: "delegation dependencies form a cycle",
        },
      };
    }
  }

  return { dependsOn: [...requested], error: null };
}

/**
 * Project queue posture from persisted rows without writing or scheduling.
 *
 * Expiry is evaluated against `computedAt` instead of updating plan rows, so a
 * GET cannot change stored state.
 */
export function projectDelegationQueue(
  plans: DelegationQueueSourcePlan[],
  executionStatuses: ReadonlyMap<string, DelegationQueueExecutionStatus | null>,
  computedAt = Date.now(),
): DelegationQueueProjection {
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  const terminal = (id: string): boolean => {
    const plan = planById.get(id);
    if (!plan) return false;
    const executionState = executionQueueState(executionStatuses.get(id) ?? null);
    if (executionState === "active" || executionState === "unknown") return false;
    return executionState === "terminal" || planIsTerminal(plan, computedAt);
  };

  const entries: DelegationQueueEntry[] = plans.map((plan) => {
    const executionStatus = executionStatuses.get(plan.id) ?? null;
    const blockedByDependencies = plan.dependsOn.filter((id) => !terminal(id));
    const executionState = executionQueueState(executionStatus);
    let queueState: DelegationQueueState;
    if (executionState === "active") {
      queueState = "active";
    } else if (executionState === "unknown") {
      queueState = "unknown";
    } else if (executionState === "terminal" || planIsTerminal(plan, computedAt)) {
      queueState = "terminal";
    } else if (blockedByDependencies.length > 0) {
      queueState = "blocked_by_dependencies";
    } else {
      queueState = "ready";
    }
    return {
      delegationId: plan.id,
      dependsOn: plan.dependsOn,
      blockedByDependencies,
      queueState,
      planStatus: plan.status,
      executionStatus,
      expiresAt: plan.expiresAt,
    };
  });

  const counts = Object.fromEntries(
    DELEGATION_QUEUE_STATES.map((state) => [state, 0]),
  ) as Record<DelegationQueueState, number>;
  for (const entry of entries) counts[entry.queueState] += 1;

  return { computedAt, entries, counts };
}
