import {
  DELEGATION_QUEUE_STATES,
  type DelegationQueueExecutionStatus,
  type DelegationPlan,
  type DelegationQueueState,
  type DelegationReviewGraph,
  type DelegationReviewNode,
} from "./contracts.js";
import { projectDelegationQueue } from "./delegationQueue.js";

export const MAX_DELEGATION_REVIEW_PLANS = 20;
export const MAX_DELEGATION_REVIEW_ROUNDS = 3;

/** Persisted fields used by review validation and graph projection. */
export type DelegationReviewSourcePlan = Pick<
  DelegationPlan,
  | "id"
  | "sourceAgentId"
  | "sourceAgentName"
  | "sourceHostId"
  | "sourceSessionId"
  | "status"
  | "dependsOn"
  | "expiresAt"
>;

/**
 * Plans that cannot be reviewed because they have already left the planned
 * state. The caller must reject confirmation rather than silently accepting a
 * review of work that no longer exists as a request.
 */
export function terminalReviewPlanIds(
  planIds: string[],
  plans: DelegationReviewSourcePlan[],
  now = Date.now(),
): string[] {
  const byId = new Map(plans.map((plan) => [plan.id, plan]));
  return planIds.filter((id) => {
    const plan = byId.get(id);
    if (!plan) return true;
    return plan.status === "canceled" || plan.status === "expired" || plan.expiresAt <= now;
  });
}

/**
 * Join reviewed plan rows with the existing queue projection.
 *
 * Missing plans are reported instead of invented, and expiry is evaluated
 * against `computedAt` without mutating the rows.
 */
export function collectDelegationReviewGraph(
  planIds: string[],
  plans: DelegationReviewSourcePlan[],
  executionStatuses: ReadonlyMap<string, DelegationQueueExecutionStatus | null>,
  computedAt = Date.now(),
): DelegationReviewGraph {
  const queue = projectDelegationQueue(plans, executionStatuses, computedAt);
  const planById = new Map(plans.map((plan) => [plan.id, plan]));
  const queueById = new Map(queue.entries.map((entry) => [entry.delegationId, entry]));

  const nodes: DelegationReviewNode[] = [];
  const unresolvedPlanIds: string[] = [];
  for (const planId of planIds) {
    const plan = planById.get(planId);
    const entry = queueById.get(planId);
    if (!plan || !entry) {
      unresolvedPlanIds.push(planId);
      continue;
    }
    nodes.push({
      delegationId: plan.id,
      sourceAgentId: plan.sourceAgentId,
      sourceAgentName: plan.sourceAgentName,
      planStatus: entry.planStatus,
      queueState: entry.queueState,
      dependsOn: entry.dependsOn,
      blockedByDependencies: entry.blockedByDependencies,
      expiresAt: entry.expiresAt,
    });
  }

  const edges: Array<{ from: string; to: string }> = [];
  for (const node of nodes) {
    for (const dependencyId of node.dependsOn) {
      edges.push({ from: node.delegationId, to: dependencyId });
    }
  }

  const counts = Object.fromEntries(
    DELEGATION_QUEUE_STATES.map((state) => [state, 0]),
  ) as Record<DelegationQueueState, number>;
  for (const node of nodes) counts[node.queueState] += 1;

  return { computedAt, nodes, edges, unresolvedPlanIds, counts };
}
