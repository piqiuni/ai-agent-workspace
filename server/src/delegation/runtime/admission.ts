import type { DelegationPermission, ProviderId } from "../../contracts.js";
import type { ProviderAdapter, ProviderStartOutcome } from "./adapter.js";
import { assertUsableProviderAdapter } from "./adapter.js";
import type { ProviderRuntimeCapabilityEvidenceV1 } from "./capabilities.js";
import { fail, isTerminalRuntimeState } from "./lifecycle.js";
import { settleUnknown } from "./reconcile.js";
import { boundedErrorCode, boundedText, RUNTIME_RESULT_ERROR_LIMIT } from "./results.js";
import type { DelegationRuntimeRun, DelegationRuntimeStore } from "./store.js";

export interface StartRuntimeInput {
  userId: string;
  executionId: string;
  delegationId: string;
  providerId: ProviderId;
  hostId: string;
  workspaceId: string;
  permission: DelegationPermission;
  taskPrompt: string;
  cancelEpoch: number;
  capabilityEvidence?: ProviderRuntimeCapabilityEvidenceV1;
}

function validNativeRunId(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export async function startRuntimeExecution(
  store: DelegationRuntimeStore,
  adapter: ProviderAdapter,
  input: StartRuntimeInput,
  now = Date.now(),
): Promise<DelegationRuntimeRun> {
  assertUsableProviderAdapter(adapter.descriptor, input.providerId);

  const created = store.insert({
    executionId: input.executionId,
    userId: input.userId,
    delegationId: input.delegationId,
    providerId: input.providerId,
    hostId: input.hostId,
    workspaceId: input.workspaceId,
    adapterVersion: adapter.descriptor.version,
    capabilityEvidence: input.capabilityEvidence,
    cancelEpoch: input.cancelEpoch,
    now,
  });
  if (!created) {
    fail(
      409,
      "runtime_execution_exists",
      "this delegation already has a runtime execution; it was not replayed",
    );
  }

  const dispatching = store.transition({
    userId: input.userId,
    executionId: input.executionId,
    expectedRevision: created.revision,
    expectedStates: ["queued"],
    nextState: "dispatching",
    now,
  });
  if (!dispatching) {
    fail(409, "runtime_state_conflict", "runtime execution was claimed by another transition");
  }

  let start: ProviderStartOutcome;
  try {
    start = await adapter.start({
      executionId: input.executionId,
      delegationId: input.delegationId,
      providerId: input.providerId,
      permission: input.permission,
      taskPrompt: input.taskPrompt,
    });
  } catch (cause) {
    const current = store.get(input.userId, input.executionId);
    if (!current) {
      fail(409, "runtime_state_conflict", "runtime execution disappeared during adapter start");
    }
    if (isTerminalRuntimeState(current.state)) return current;
    const detail = cause instanceof Error ? cause.message : "adapter start threw";
    return settleUnknown(
      store,
      current,
      "adapter_start_outcome_unknown",
      `Provider adapter did not return a start result: ${detail}`,
      now,
    );
  }

  if (!start.accepted) {
    const current = store.get(input.userId, input.executionId);
    if (current?.state === "cancel_requested") {
      return settleUnknown(
        store,
        current,
        "cancel_race_during_start",
        "Cancellation raced with a rejected start; the Provider outcome is unknown",
        now,
      );
    }
    const rejected = store.transition({
      userId: input.userId,
      executionId: input.executionId,
      expectedRevision: dispatching.revision,
      expectedStates: ["dispatching"],
      nextState: "failed",
      patch: {
        errorCode: boundedErrorCode(start.code),
        error: boundedText(start.message, RUNTIME_RESULT_ERROR_LIMIT),
        endedAt: now,
      },
      now,
    });
    if (!rejected) {
      fail(409, "runtime_state_conflict", "runtime state changed before start rejection was recorded");
    }
    return rejected;
  }

  if (!validNativeRunId(start.nativeRunId)) {
    const current = store.get(input.userId, input.executionId);
    if (!current) {
      fail(409, "runtime_state_conflict", "runtime execution disappeared during adapter start");
    }
    if (isTerminalRuntimeState(current.state)) return current;
    return settleUnknown(
      store,
      current,
      "adapter_start_invalid_run_id",
      "Provider accepted a run but returned an unusable native run ID; the outcome is unknown",
      now,
    );
  }

  const running = store.transition({
    userId: input.userId,
    executionId: input.executionId,
    expectedRevision: dispatching.revision,
    expectedStates: ["dispatching"],
    nextState: "running",
    patch: {
      nativeRunId: start.nativeRunId,
      adapterVersion: adapter.descriptor.version,
      startedAt: now,
    },
    now,
  });
  if (!running) {
    const current = store.get(input.userId, input.executionId);
    if (current?.state === "cancel_requested") {
      try {
        const withNativeRunId = store.transition({
          userId: input.userId,
          executionId: input.executionId,
          expectedRevision: current.revision,
          expectedStates: ["cancel_requested"],
          nextState: "cancel_requested",
          patch: {
            nativeRunId: start.nativeRunId,
            adapterVersion: adapter.descriptor.version,
          },
          now,
        });
        if (!withNativeRunId) {
          const latest = store.get(input.userId, input.executionId);
          if (!latest) fail(409, "runtime_state_conflict", "runtime execution disappeared after adapter start");
          if (isTerminalRuntimeState(latest.state)) return latest;
          return settleUnknown(
            store,
            latest,
            "cancel_race_after_start",
            "Cancellation raced with adapter start and the native run could not be recorded",
            now,
          );
        }
        const outcome = await adapter.cancel(start.nativeRunId);
        if (outcome !== "acknowledged") {
          return settleUnknown(
            store,
            withNativeRunId,
            "cancel_outcome_unknown",
            `Provider cancellation returned ${outcome}; the run must not be replayed`,
            now,
          );
        }
      } catch {
        const latest = store.get(input.userId, input.executionId);
        if (!latest) {
          fail(409, "runtime_state_conflict", "runtime execution disappeared after adapter start");
        }
        if (isTerminalRuntimeState(latest.state)) return latest;
        return settleUnknown(
          store,
          latest,
          "cancel_outcome_unknown",
          "Provider cancellation did not return a result; the run must not be replayed",
          now,
        );
      }
      const latest = store.get(input.userId, input.executionId);
      if (!latest) {
        fail(409, "runtime_state_conflict", "runtime execution disappeared after adapter start");
      }
      if (isTerminalRuntimeState(latest.state)) return latest;
      return latest;
    }
    fail(409, "runtime_state_conflict", "runtime state changed before the accepted run was recorded");
  }
  return running;
}
