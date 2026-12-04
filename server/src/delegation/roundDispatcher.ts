import crypto from "node:crypto";
import type { StructuredRequestConnection } from "../codexNativeAdapter.js";
import {
  getDelegation,
  getDelegationDispatchIntent,
  getDelegationRuntimeRun,
  getHost,
  getHostRuntimeCapabilityEvidence,
  getWorkspace,
  listHostEvents,
  transitionDelegationRuntimeRun,
} from "../db.js";
import { DelegationAdmissionError } from "../delegationAdmission.js";
import {
  DelegationDispatchError,
  evaluateDelegationDispatch,
} from "../delegationDispatch.js";
import {
  assertUsableProviderRuntimeCapabilities,
  DelegationRuntimeError,
  isTerminalRuntimeState,
  redactRuntimeSecrets,
  RUNTIME_TASK_PROMPT_LIMIT,
  type HostExecutorRequestV1,
} from "../delegationRuntime.js";
import { delegationRuntimeStore } from "../delegationRuntimeStore.js";
import { HostDisabledError, isHostDisabled } from "../hostDisabled.js";
import {
  cancelHostExecutorExecution,
  executeHostExecutorRequest,
  HostExecutorRequestError,
} from "../hostExecutor.js";
import { dbHostExecutorResolver, workspaceRootDigest } from "../hostExecutorResolver.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "../hostPathScope.js";
import { connectionFor, observedConnectionFor } from "../hub.js";
import { redactAbsolutePaths } from "../probe.js";
import type {
  RoundCapabilityEvidenceReader,
  RoundControllerPorts,
  RoundPlanCancelOutcome,
  RoundPlanDispatcher,
  RoundPlanDispatchOutcome,
} from "./roundControllerContract.js";

/**
 * Wave 1 default capability reader backed by the frozen DB store.
 * Post-Wave-1 integration switches this default to `getValidHostCapabilityEvidence`
 * from `#23` (identical return contract `ProviderRuntimeCapabilityEvidenceV1 | null`).
 */
export const defaultReadCapabilityEvidence: RoundCapabilityEvidenceReader = (
  userId,
  hostId,
  providerId,
  options,
) => getHostRuntimeCapabilityEvidence(userId, hostId, providerId, options?.now);

export function defaultIsHostDisconnected(userId: string, hostId: string): boolean {
  const live = observedConnectionFor(userId, hostId);
  if (live) {
    return live.state.status === "offline" || live.state.status === "auth-required";
  }
  const latestEvent = listHostEvents(userId, { hostId, limit: 1 })[0];
  return (
    latestEvent?.status === "offline" || latestEvent?.status === "auth-required"
  );
}

function safeReason(value: string): string {
  return redactRuntimeSecrets(redactAbsolutePaths(value) ?? "") || "dispatch blocked";
}

function isTransportDisconnectError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause ?? "");
  return /offline|disconnected|closed|unreachable|ECONNREFUSED|ECONNRESET|ETIMEDOUT|timeout/i.test(
    message,
  );
}

/**
 * Production default round plan dispatcher.
 *
 * Strictly enforces:
 * 1) confirmed `delegation_dispatch_intents` (never auto-confirms),
 * 2) fresh `evaluateDelegationDispatch` pass,
 * 3) fresh production capability evidence (fail-closed; no test-fixture),
 * 4) verified workspace with pre-existing branch (never creates worktrees,
 *    never merges/pushes, never executes acceptance commands).
 */
export function createDefaultRoundPlanDispatcher(
  ports: Pick<
    RoundControllerPorts,
    "readCapabilityEvidence" | "evaluateDispatch" | "isHostDisconnected"
  > = {},
): RoundPlanDispatcher {
  const readCapabilityEvidence =
    ports.readCapabilityEvidence ?? defaultReadCapabilityEvidence;
  const evaluateDispatch = ports.evaluateDispatch ?? evaluateDelegationDispatch;
  const isHostDisconnected = ports.isHostDisconnected ?? defaultIsHostDisconnected;

  return {
    async dispatchPlan({ userId, plan, now }): Promise<RoundPlanDispatchOutcome> {
      const delegation = getDelegation(userId, plan.id);
      if (!delegation) {
        return {
          ok: false,
          planId: plan.id,
          code: "plan_not_found",
          reason: "delegation plan not found",
          terminalState: "blocked",
        };
      }
      if (delegation.status !== "planned" || delegation.expiresAt <= now) {
        return {
          ok: false,
          planId: plan.id,
          code: delegation.status === "canceled" ? "plan_canceled" : "plan_expired",
          reason: "delegation plan is no longer dispatchable",
          terminalState: "blocked",
        };
      }

      const intent = getDelegationDispatchIntent(userId, plan.id);
      if (!intent || intent.status !== "confirmed") {
        return {
          ok: false,
          planId: plan.id,
          code: "dispatch_confirmation_required",
          reason:
            "delegation dispatch intent must be confirmed before round execution",
          terminalState: "blocked",
        };
      }

      try {
        const evaluation = await evaluateDispatch(userId, plan.id, now);
        if (evaluation.currentState !== "queued_for_confirmation") {
          const hasUnknown = evaluation.unknownChecks.length > 0;
          return {
            ok: false,
            planId: plan.id,
            code: hasUnknown ? "dispatch_outcome_unknown" : "dispatch_blocked",
            reason: hasUnknown
              ? `dispatch preconditions include unknown checks: ${evaluation.unknownChecks.join(", ")}`
              : `dispatch preconditions failed: ${evaluation.blockers.join(", ")}`,
            terminalState: hasUnknown ? "outcome_unknown" : "blocked",
          };
        }
      } catch (cause) {
        if (cause instanceof DelegationDispatchError) {
          return {
            ok: false,
            planId: plan.id,
            code: cause.code,
            reason: safeReason(cause.message),
            terminalState: "blocked",
          };
        }
        return {
          ok: false,
          planId: plan.id,
          code: "dispatch_outcome_unknown",
          reason: safeReason(
            cause instanceof Error
              ? cause.message
              : "dispatch precondition evaluation failed unexpectedly",
          ),
          terminalState: "outcome_unknown",
        };
      }

      if (delegation.permission === "readonly") {
        return {
          ok: false,
          planId: plan.id,
          code: "readonly_runtime_blocked",
          reason: "readonly delegation cannot start a writable runtime",
          terminalState: "blocked",
        };
      }
      if (delegation.targetProviderId !== "codex") {
        return {
          ok: false,
          planId: plan.id,
          code: "provider_adapter_unsupported",
          reason: "structured round dispatch currently supports Codex only",
          terminalState: "blocked",
        };
      }

      const taskPrompt = delegation.taskPrompt.trim();
      if (!taskPrompt || taskPrompt.length > RUNTIME_TASK_PROMPT_LIMIT) {
        return {
          ok: false,
          planId: plan.id,
          code: "task_prompt_missing",
          reason:
            "delegation plan requires a bounded taskPrompt for round dispatch",
          terminalState: "blocked",
        };
      }

      const host = getHost(userId, delegation.targetHostId);
      if (!host) {
        return {
          ok: false,
          planId: plan.id,
          code: "host_not_found",
          reason: "target Host not found",
          terminalState: "blocked",
        };
      }
      if (isHostDisabled(host.config)) {
        return {
          ok: false,
          planId: plan.id,
          code: "host_disabled",
          reason: "target Host is disabled",
          terminalState: "blocked",
        };
      }
      if (isHostDisconnected(userId, host.id)) {
        return {
          ok: false,
          planId: plan.id,
          code: "host_disconnected",
          reason: "target Host is offline or requires authentication",
          terminalState: "disconnected",
        };
      }

      const rawEvidence = readCapabilityEvidence(
        userId,
        host.id,
        delegation.targetProviderId,
        { now, expectedConfigVersion: host.updatedAt },
      );
      let runtimeCapabilities;
      try {
        runtimeCapabilities = assertUsableProviderRuntimeCapabilities(
          rawEvidence,
          { providerId: delegation.targetProviderId, hostId: host.id, now },
          { allowTestFixture: false },
        );
      } catch (cause) {
        if (cause instanceof DelegationRuntimeError) {
          return {
            ok: false,
            planId: plan.id,
            code: cause.code,
            reason: safeReason(cause.message),
            terminalState: "blocked",
          };
        }
        return {
          ok: false,
          planId: plan.id,
          code: "provider_adapter_unverified",
          reason: safeReason(
            cause instanceof Error
              ? cause.message
              : "capability evidence validation failed unexpectedly",
          ),
          terminalState: "blocked",
        };
      }

      const workspace = getWorkspace(userId, delegation.targetWorkspaceId);
      if (!workspace || workspace.hostId !== host.id) {
        return {
          ok: false,
          planId: plan.id,
          code: "workspace_identity_changed",
          reason: "target Workspace is missing or belongs to a different Host",
          terminalState: "blocked",
        };
      }
      if (!workspace.branch) {
        return {
          ok: false,
          planId: plan.id,
          code: "worktree_identity_missing",
          reason:
            "target Workspace has no registered branch; round controller never creates worktrees automatically",
          terminalState: "blocked",
        };
      }

      const executionId = crypto.randomUUID();
      try {
        const scope = verifiedWorkspaceScope(userId, host, workspace.id);
        const request: HostExecutorRequestV1 = {
          version: "host-executor-v1",
          executionId,
          delegationId: plan.id,
          hostId: host.id,
          providerId: "codex",
          workspace: {
            id: workspace.id,
            rootDigest: workspaceRootDigest(scope),
          },
          worktree: {
            branch: workspace.branch,
            directoryId: workspace.id,
          },
          policy: {
            permission: delegation.permission,
            taskPrompt,
            acceptanceProfileIds: delegation.acceptanceProfileIds,
            deadline: delegation.expiresAt,
            cancelEpoch: 0,
          },
        };
        const connection = connectionFor(userId, host);
        const structuredConnection: StructuredRequestConnection = {
          request: (method, params) => connection.request(method, params),
        };
        const run = await executeHostExecutorRequest(request, {
          authenticatedUserId: userId,
          resolver: dbHostExecutorResolver(userId),
          runtimeStore: delegationRuntimeStore,
          connection: structuredConnection,
          runtimeCapabilities,
          allowTestFixtureCapabilities: false,
          now,
        });
        if (run.state === "outcome_unknown") {
          return {
            ok: false,
            planId: plan.id,
            code: run.errorCode ?? "operation_outcome_unknown",
            reason: safeReason(
              run.error ?? "runtime dispatch ended in outcome_unknown",
            ),
            terminalState: "outcome_unknown",
          };
        }
        if (run.state === "failed" || run.state === "canceled") {
          return {
            ok: false,
            planId: plan.id,
            code: run.errorCode ?? `runtime_${run.state}`,
            reason: safeReason(run.error ?? `runtime execution ${run.state}`),
            terminalState: "blocked",
          };
        }
        return {
          ok: true,
          planId: plan.id,
          executionId: run.executionId,
          state: run.state,
        };
      } catch (cause) {
        if (cause instanceof DelegationAdmissionError) {
          return {
            ok: false,
            planId: plan.id,
            code: "runtime_capacity_exceeded",
            reason: safeReason(cause.message),
          };
        }
        if (
          cause instanceof HostExecutorRequestError ||
          cause instanceof DelegationRuntimeError ||
          cause instanceof WorkspaceScopeError
        ) {
          return {
            ok: false,
            planId: plan.id,
            code: cause.code,
            reason: safeReason(cause.message),
            terminalState:
              cause.code === "operation_outcome_unknown"
                ? "outcome_unknown"
                : "blocked",
          };
        }
        if (cause instanceof HostDisabledError) {
          return {
            ok: false,
            planId: plan.id,
            code: "host_disabled",
            reason: "target Host is disabled",
            terminalState: "blocked",
          };
        }
        const persisted = getDelegationRuntimeRun(userId, executionId);
        if (persisted?.state === "outcome_unknown") {
          return {
            ok: false,
            planId: plan.id,
            code: persisted.errorCode ?? "operation_outcome_unknown",
            reason: safeReason(
              persisted.error ?? "runtime dispatch outcome is unknown",
            ),
            terminalState: "outcome_unknown",
          };
        }
        return {
          ok: false,
          planId: plan.id,
          code: isTransportDisconnectError(cause)
            ? "host_disconnected"
            : "dispatch_failed",
          reason: safeReason(
            cause instanceof Error ? cause.message : "round plan dispatch failed",
          ),
          terminalState: isTransportDisconnectError(cause)
            ? "disconnected"
            : "outcome_unknown",
        };
      }
    },

    async cancelExecution({
      userId,
      planId,
      executionId,
      now,
    }): Promise<RoundPlanCancelOutcome> {
      const run = getDelegationRuntimeRun(userId, executionId);
      if (!run || run.delegationId !== planId) {
        return {
          planId,
          executionId,
          state: "outcome_unknown",
          confirmed: false,
          errorCode: "runtime_execution_not_found",
          error: "runtime execution could not be located during cancellation",
        };
      }
      if (isTerminalRuntimeState(run.state)) {
        return {
          planId,
          executionId,
          state: run.state,
          confirmed: run.state !== "outcome_unknown",
          errorCode: run.errorCode,
          error: run.error,
        };
      }
      if (run.state === "cancel_requested") {
        const confirmed = Boolean(run.nativeRunId);
        return {
          planId,
          executionId,
          state: "cancel_requested",
          confirmed,
          errorCode: confirmed
            ? run.errorCode
            : (run.errorCode ?? "cancel_outcome_unknown"),
          error: confirmed
            ? run.error
            : (run.error ?? "cancellation is pending without a confirmed Provider run ID"),
        };
      }

      const host = getHost(userId, run.hostId);
      if (!host || isHostDisabled(host.config) || isHostDisconnected(userId, host.id)) {
        const settled = transitionDelegationRuntimeRun({
          userId,
          executionId: run.executionId,
          expectedRevision: run.revision,
          expectedStates: [run.state],
          nextState: "outcome_unknown",
          patch: {
            errorCode: "cancel_outcome_unknown",
            error:
              "Cancellation could not be confirmed because target Host was unavailable",
            endedAt: now,
          },
          now,
        });
        return {
          planId,
          executionId,
          state: settled?.state ?? "outcome_unknown",
          confirmed: false,
          errorCode: "cancel_outcome_unknown",
          error:
            "Cancellation could not be confirmed because target Host was unavailable",
        };
      }

      try {
        const connection = connectionFor(userId, host);
        const structuredConnection: StructuredRequestConnection = {
          request: (method, params) => connection.request(method, params),
        };
        const canceled = await cancelHostExecutorExecution(run.executionId, {
          authenticatedUserId: userId,
          runtimeStore: delegationRuntimeStore,
          connection: structuredConnection,
          now,
        });
        const confirmed =
          canceled.state === "canceled" ||
          (canceled.state === "cancel_requested" && Boolean(canceled.nativeRunId));
        return {
          planId,
          executionId,
          state: canceled.state,
          confirmed,
          errorCode: confirmed
            ? canceled.errorCode
            : (canceled.errorCode ?? "cancel_outcome_unknown"),
          error: confirmed
            ? canceled.error
            : (canceled.error ??
              "cancellation could not be confirmed without a Provider run ID"),
        };
      } catch (cause) {
        const latest = getDelegationRuntimeRun(userId, run.executionId);
        if (latest && !isTerminalRuntimeState(latest.state)) {
          transitionDelegationRuntimeRun({
            userId,
            executionId: latest.executionId,
            expectedRevision: latest.revision,
            expectedStates: [latest.state],
            nextState: "outcome_unknown",
            patch: {
              errorCode: "cancel_outcome_unknown",
              error: safeReason(
                cause instanceof Error
                  ? cause.message
                  : "cancellation failed without confirmation",
              ),
              endedAt: now,
            },
            now,
          });
        }
        return {
          planId,
          executionId,
          state: "outcome_unknown",
          confirmed: false,
          errorCode: "cancel_outcome_unknown",
          error: safeReason(
            cause instanceof Error
              ? cause.message
              : "cancellation failed without confirmation",
          ),
        };
      }
    },
  };
}
