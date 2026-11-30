import type {
  DelegationQueueExecutionStatus,
  DelegationQueueEntry,
  DelegationQueueState,
} from "./contracts.js";
import { delegationExecutionReservesCapacity } from "./delegationQueue.js";

export interface DelegationAdmissionCandidate {
  delegationId: string;
  targetHostId: string;
  targetWorkspaceId: string;
  createdAt: number;
  expiresAt: number;
  queueState: DelegationQueueState;
  executionStatus: DelegationQueueExecutionStatus | null;
  blockedByDependencies: string[];
}

export interface DelegationAdmissionOptions {
  maxParallel?: number;
  maxPerHost?: number;
  maxPerWorkspace?: number;
  computedAt?: number;
}

export const DEFAULT_DELEGATION_ADMISSION_LIMITS = Object.freeze({
  maxParallel: 4,
  maxPerHost: 2,
  maxPerWorkspace: 1,
});

export type DelegationAdmissionCapacityReason =
  | "global_capacity"
  | "host_capacity"
  | "workspace_capacity";

export class DelegationAdmissionError extends Error {
  constructor(readonly reason: DelegationAdmissionCapacityReason) {
    super(`delegation runtime ${reason.replace("_", " ")} limit reached`);
    this.name = "DelegationAdmissionError";
  }
}

export interface DelegationAdmissionDecision {
  delegationId: string;
  decision: "admitted" | "deferred";
  reason:
    | "admitted"
    | "not_ready"
    | "host_capacity"
    | "workspace_capacity"
    | "global_capacity"
    | "expired";
}

export interface DelegationAdmissionProjection {
  revision: "delegation-admission-v1";
  computedAt: number;
  limits: {
    maxParallel: number;
    maxPerHost: number;
    maxPerWorkspace: number;
  };
  admitted: string[];
  decisions: DelegationAdmissionDecision[];
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isInteger(value) && value! > 0 ? value! : fallback;
}

/**
 * Deterministically select ready delegation plans without mutating state.
 *
 * This is an admission projection only. It does not confirm dispatch intents,
 * start Provider runs, create worktrees, or execute acceptance profiles.
 */
export function projectDelegationAdmission(
  candidates: DelegationAdmissionCandidate[],
  options: DelegationAdmissionOptions = {},
): DelegationAdmissionProjection {
  const computedAt = options.computedAt ?? Date.now();
  const limits = {
    maxParallel: positiveLimit(options.maxParallel, DEFAULT_DELEGATION_ADMISSION_LIMITS.maxParallel),
    maxPerHost: positiveLimit(options.maxPerHost, DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerHost),
    maxPerWorkspace: positiveLimit(
      options.maxPerWorkspace,
      DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerWorkspace,
    ),
  };
  const ordered = [...candidates].sort(
    (left, right) => left.createdAt - right.createdAt || left.delegationId.localeCompare(right.delegationId),
  );
  const hostCounts = new Map<string, number>();
  const workspaceCounts = new Map<string, number>();
  let globalCount = 0;
  const decisions: DelegationAdmissionDecision[] = [];
  const admitted: string[] = [];

  // Existing work reserves capacity before any new ready candidate is considered.
  for (const candidate of ordered) {
    if (
      candidate.queueState !== "active"
      && candidate.queueState !== "unknown"
      && !delegationExecutionReservesCapacity(candidate.executionStatus)
    ) {
      continue;
    }
    globalCount += 1;
    hostCounts.set(candidate.targetHostId, (hostCounts.get(candidate.targetHostId) ?? 0) + 1);
    workspaceCounts.set(
      candidate.targetWorkspaceId,
      (workspaceCounts.get(candidate.targetWorkspaceId) ?? 0) + 1,
    );
  }

  for (const candidate of ordered) {
    let reason: DelegationAdmissionDecision["reason"] = "admitted";
    if (candidate.expiresAt <= computedAt) reason = "expired";
    else if (
      candidate.queueState !== "ready"
      || candidate.executionStatus !== null
      || candidate.blockedByDependencies.length > 0
    ) reason = "not_ready";
    else if (globalCount >= limits.maxParallel) reason = "global_capacity";
    else if ((hostCounts.get(candidate.targetHostId) ?? 0) >= limits.maxPerHost) reason = "host_capacity";
    else if ((workspaceCounts.get(candidate.targetWorkspaceId) ?? 0) >= limits.maxPerWorkspace) {
      reason = "workspace_capacity";
    }

    if (reason === "admitted") {
      admitted.push(candidate.delegationId);
      globalCount += 1;
      hostCounts.set(candidate.targetHostId, (hostCounts.get(candidate.targetHostId) ?? 0) + 1);
      workspaceCounts.set(
        candidate.targetWorkspaceId,
        (workspaceCounts.get(candidate.targetWorkspaceId) ?? 0) + 1,
      );
    }
    decisions.push({
      delegationId: candidate.delegationId,
      decision: reason === "admitted" ? "admitted" : "deferred",
      reason,
    });
  }

  return { revision: "delegation-admission-v1", computedAt, limits, admitted, decisions };
}

export function candidatesFromQueue(
  plans: Array<{
    id: string;
    targetHostId: string;
    targetWorkspaceId: string;
    createdAt: number;
    expiresAt: number;
  }>,
  queue: DelegationQueueEntry[],
): DelegationAdmissionCandidate[] {
  const queueById = new Map(queue.map((entry) => [entry.delegationId, entry]));
  return plans.flatMap((plan) => {
    const entry = queueById.get(plan.id);
    if (!entry) return [];
    return [{
      delegationId: plan.id,
      targetHostId: plan.targetHostId,
      targetWorkspaceId: plan.targetWorkspaceId,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      queueState: entry.queueState,
      executionStatus: entry.executionStatus,
      blockedByDependencies: entry.blockedByDependencies,
    }];
  });
}
