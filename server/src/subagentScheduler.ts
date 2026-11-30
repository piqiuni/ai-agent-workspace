import type { DelegationAcceptanceProfile, DelegationPlan } from "./contracts.js";
import {
  projectDelegationAdmission,
  type DelegationAdmissionOptions,
  type DelegationAdmissionProjection,
  type DelegationAdmissionCandidate,
} from "./delegationAdmission.js";

export interface SubagentSchedulerOptions extends DelegationAdmissionOptions {
  computedAt?: number;
  /** The current model is intentionally provider-agnostic; DeepSeek is excluded. */
  model?: "current";
  reasoning?: "low";
  owner?: string;
}

export interface SubagentScheduleTask {
  delegationId: string;
  decision: "admitted" | "deferred";
  reason: "admitted" | "not_ready" | "host_capacity" | "workspace_capacity" | "global_capacity" | "expired";
  model: "current";
  reasoning: "low";
  owner: string | null;
  ownerAgentId: string;
  ownerAgentName: string;
  targetHostId: string;
  targetWorkspaceId: string;
  dependsOn: string[];
  conflictGroup: string;
  timeoutSeconds: number;
  createdAt: number;
  expiresAt: number;
  acceptanceProfiles: DelegationAcceptanceProfile[];
  acceptanceExecution: "blocked";
  execution: "not_started";
}

export interface SubagentScheduleProjection {
  revision: "subagent-scheduler-v1";
  computedAt: number;
  policy: {
    model: "current";
    reasoning: "low";
    deepseek: "forbidden";
    execution: "projection_only";
  };
  admission: DelegationAdmissionProjection;
  tasks: SubagentScheduleTask[];
}

function conflictGroup(plan: Pick<DelegationPlan, "targetHostId" | "targetWorkspaceId">): string {
  return `${plan.targetHostId}:${plan.targetWorkspaceId}`;
}

export function projectSubagentSchedule(
  plans: DelegationPlan[],
  candidates: DelegationAdmissionCandidate[],
  options: SubagentSchedulerOptions = {},
): SubagentScheduleProjection {
  const computedAt = options.computedAt ?? Date.now();
  const admission = projectDelegationAdmission(candidates, { ...options, computedAt });
  const decisions = new Map(admission.decisions.map((decision) => [decision.delegationId, decision]));
  const tasks = plans
    .map((plan) => {
      const decision = decisions.get(plan.id);
      if (!decision) return null;
      return {
        delegationId: plan.id,
        decision: decision.decision,
        reason: decision.reason,
        model: "current" as const,
        reasoning: "low" as const,
        owner: options.owner ?? null,
        ownerAgentId: plan.sourceAgentId,
        ownerAgentName: plan.sourceAgentName,
        targetHostId: plan.targetHostId,
        targetWorkspaceId: plan.targetWorkspaceId,
        dependsOn: [...plan.dependsOn],
        conflictGroup: conflictGroup(plan),
        timeoutSeconds: plan.timeoutSeconds,
        createdAt: plan.createdAt,
        expiresAt: plan.expiresAt,
        acceptanceProfiles: plan.acceptanceProfiles.map((profile) => ({ ...profile })),
        acceptanceExecution: "blocked" as const,
        execution: "not_started" as const,
      };
    })
    .filter((task): task is SubagentScheduleTask => task !== null);

  return {
    revision: "subagent-scheduler-v1",
    computedAt,
    policy: {
      model: "current",
      reasoning: "low",
      deepseek: "forbidden",
      execution: "projection_only",
    },
    admission,
    tasks,
  };
}
