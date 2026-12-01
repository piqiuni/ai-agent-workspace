import path from "node:path";
import type {
  DelegationDispatchCheck,
  DelegationDispatchCheckState,
  DelegationDispatchIntent,
  DelegationDispatchState,
} from "./contracts.js";
import {
  getDelegation,
  getDelegationRun,
  getHost,
  listDelegations,
  listDelegationRuns,
  listDelegationQueueExecutionStatuses,
  listDelegationRuntimeRuns,
  type DelegationDispatchIntentRow,
} from "./db.js";
import { projectDelegationQueue } from "./delegationQueue.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "./hostPathScope.js";
import { providerCapabilityDescriptor } from "./providers.js";

export class DelegationDispatchError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationDispatchError";
  }
}

export interface DelegationDispatchEvaluation {
  delegationId: string;
  currentState: DelegationDispatchState;
  blockers: string[];
  unknownChecks: string[];
  checks: DelegationDispatchCheck[];
  evaluatedAt: number;
}

function samePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  if (process.platform === "win32") {
    return resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
  }
  return resolvedLeft === resolvedRight;
}

/**
 * Re-read every precondition for an eventual dispatch without writing anything
 * or contacting a Provider. A failed or indeterminate check makes the intent
 * `blocked`; no result can make it `confirmed`, because that transition is only
 * an explicit authenticated POST.
 */
export async function evaluateDelegationDispatch(
  userId: string,
  delegationId: string,
  now = Date.now(),
): Promise<DelegationDispatchEvaluation> {
  const delegation = getDelegation(userId, delegationId);
  if (!delegation) {
    throw new DelegationDispatchError(404, "not_found", "delegation plan not found");
  }

  const checks: DelegationDispatchCheck[] = [];
  const add = (
    id: string,
    state: DelegationDispatchCheckState,
    detail: string | null = null,
  ): void => {
    checks.push({ id, state, detail });
  };

  add(
    "plan_status",
    delegation.status === "planned" ? "pass" : "fail",
    delegation.status === "planned" ? null : `delegation plan is ${delegation.status}`,
  );
  add(
    "plan_expiry",
    delegation.expiresAt > now ? "pass" : "fail",
    delegation.expiresAt > now ? null : "delegation plan has expired",
  );
  add(
    "permission_writable",
    delegation.permission === "readonly" ? "fail" : "pass",
    delegation.permission === "readonly"
      ? "readonly delegation cannot authorize a writable dispatch"
      : null,
  );

  const host = getHost(userId, delegation.targetHostId);
  if (!host) {
    add("host_available", "fail", "target Host was not found");
  } else if (isHostDisabled(host.config)) {
    add("host_available", "fail", "target Host is disabled");
  } else {
    add("host_available", "pass");
    const targetProviderId = delegation.targetProviderId;
    const providerDescriptor = providerCapabilityDescriptor(host, targetProviderId);
    add(
      "provider_supported",
      providerDescriptor.availability === "available" ? "pass" : "fail",
      providerDescriptor.availability === "available"
        ? null
        : `target Host does not advertise ${targetProviderId}`,
    );
    // The structured runtime currently dispatches Codex only. Keep that limit
    // explicit instead of projecting another Provider as runnable.
    const structuredRuntime =
      targetProviderId === "codex"
      && (
        host.config.kind === "local"
        || (
          host.config.kind === "ssh"
          && (
            !Array.isArray(host.config.providers)
            || host.config.providers.includes("codex")
          )
        )
        || (
          host.config.kind === "ws"
          && Array.isArray(host.config.providers)
          && host.config.providers.includes("codex")
        )
      );
    add(
      "host_local",
      structuredRuntime ? "pass" : "fail",
      structuredRuntime
        ? null
        : targetProviderId === "codex"
          ? "structured runtime requires a local Host or a WS Host that explicitly advertises Codex"
          : `structured dispatch runtime is Codex-only; ${targetProviderId} is projected as blocked`,
    );
    try {
      const scope = verifiedWorkspaceScope(userId, host, delegation.targetWorkspaceId);
      add("workspace_mapping", "pass");
      add(
        "workspace_root_stable",
        samePath(scope.root, delegation.targetWorkspaceRoot) ? "pass" : "fail",
        samePath(scope.root, delegation.targetWorkspaceRoot)
          ? null
          : "verified Workspace root changed since the delegation was planned",
      );
    } catch (cause) {
      if (!(cause instanceof WorkspaceScopeError)) throw cause;
      add("workspace_mapping", "fail", `${cause.code}: ${cause.message}`);
      add(
        "workspace_root_stable",
        "fail",
        "Workspace root could not be re-verified",
      );
    }
  }

  const runs = listDelegationRuns(userId);
  const runById = new Map(runs.map((run) => [run.delegationId, run]));
  const runtimeRuns = listDelegationRuntimeRuns(userId);
  const runtimeRunById = new Map(runtimeRuns.map((run) => [run.delegationId, run]));
  const queue = projectDelegationQueue(
    listDelegations(userId),
    listDelegationQueueExecutionStatuses(userId),
    now,
  );
  const queueEntry = queue.entries.find((entry) => entry.delegationId === delegationId);
  if (!queueEntry) {
    add(
      "dependencies_terminal",
      "unknown",
      "delegation plan was not found in the current queue projection",
    );
  } else if (queueEntry.blockedByDependencies.length > 0) {
    add(
      "dependencies_terminal",
      "fail",
      `dependencies are not terminal: ${queueEntry.blockedByDependencies.join(", ")}`,
    );
  } else {
    add("dependencies_terminal", "pass");
  }

  // A failed run can be terminal for queue projection, but an unknown outcome
  // must never unlock a dependent dispatch as if it had succeeded.
  const unknownDependencies = delegation.dependsOn.filter(
    (dependencyId) =>
      runById.get(dependencyId)?.errorCode === "operation_outcome_unknown"
      || runtimeRunById.get(dependencyId)?.state === "outcome_unknown",
  );
  add(
    "dependency_outcome_unknown",
    unknownDependencies.length === 0 ? "pass" : "unknown",
    unknownDependencies.length === 0
      ? null
      : `dependency outcome is unknown and must not be replayed: ${unknownDependencies.join(", ")}`,
  );

  const run = runById.get(delegationId) ?? null;
  const runtimeRun = runtimeRunById.get(delegationId) ?? null;
  if (!run && !runtimeRun) {
    add("execution_absent", "pass");
  } else if (
    run?.errorCode === "operation_outcome_unknown"
    || runtimeRun?.state === "outcome_unknown"
  ) {
    add(
      "execution_absent",
      "unknown",
      "recorded execution outcome is unknown; it must not be replayed",
    );
  } else if (
    run?.status === "queued"
    || run?.status === "running"
    || runtimeRun?.state === "queued"
    || runtimeRun?.state === "dispatching"
    || runtimeRun?.state === "running"
    || runtimeRun?.state === "cancel_requested"
  ) {
    const status = runtimeRun?.state ?? run?.status;
    add(
      "execution_absent",
      "fail",
      `delegation execution is ${status}; another dispatch intent is not safe`,
    );
  } else {
    add(
      "execution_absent",
      "fail",
      "delegation already has an execution record; a dispatch intent will not replay it",
    );
  }

  const blockers = checks.filter((check) => check.state !== "pass").map((check) => check.id);
  const unknownChecks = checks
    .filter((check) => check.state === "unknown")
    .map((check) => check.id);

  return {
    delegationId,
    currentState: blockers.length > 0 ? "blocked" : "queued_for_confirmation",
    blockers,
    unknownChecks,
    checks,
    evaluatedAt: now,
  };
}

export function publicDelegationDispatchIntent(
  intent: DelegationDispatchIntentRow,
  evaluation: DelegationDispatchEvaluation,
): DelegationDispatchIntent {
  const settled = intent.status === "confirmed" || intent.status === "canceled";
  return {
    delegationId: intent.delegationId,
    revision: "delegation-dispatch-intent-v1",
    status: intent.status,
    currentState: settled ? intent.status : evaluation.currentState,
    requiresHumanConfirmation: true,
    dispatchAuthority: "none",
    automaticDispatch: false,
    automaticReplay: false,
    blockers: evaluation.blockers,
    recordedBlockers: intent.blockers,
    unknownChecks: evaluation.unknownChecks,
    checks: evaluation.checks,
    confirmedAt: intent.confirmedAt,
    canceledAt: intent.canceledAt,
    evaluatedAt: evaluation.evaluatedAt,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
  };
}
