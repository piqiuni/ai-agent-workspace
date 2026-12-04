import type { ProviderAdapter, ProviderAdapterEvent } from "./adapter.js";
import { fail, isTerminalRuntimeState } from "./lifecycle.js";
import { settleUnknown } from "./reconcile.js";
import {
  boundRuntimeResult,
  boundedErrorCode,
  boundedText,
  RUNTIME_RESULT_ERROR_LIMIT,
} from "./results.js";
import type { ProviderAdapterResult } from "./results.js";
import type { DelegationRuntimeRun, DelegationRuntimeStore } from "./store.js";

export async function applyRuntimeEvent(
  store: DelegationRuntimeStore,
  adapter: ProviderAdapter,
  userId: string,
  executionId: string,
  event: ProviderAdapterEvent,
  now = Date.now(),
): Promise<DelegationRuntimeRun> {
  const run = store.get(userId, executionId);
  if (!run) fail(404, "runtime_execution_not_found", "runtime execution not found");
  // Duplicate or late terminal notifications are not replayed into a new run.
  if (isTerminalRuntimeState(run.state)) return run;
  if (!run.nativeRunId || event.nativeRunId !== run.nativeRunId) {
    fail(409, "runtime_native_run_mismatch", "event does not belong to this native run");
  }

  if (event.kind === "disconnected") {
    return settleUnknown(
      store,
      run,
      "adapter_disconnected",
      "Provider adapter disconnected before a terminal outcome was observed",
      now,
    );
  }
  if (event.kind === "progress" || event.kind === "approval_required") {
    return run;
  }
  if (event.kind !== "terminal") {
    fail(400, "runtime_event_invalid", "unknown adapter event kind");
  }

  if (event.status === "canceled") {
    if (run.state !== "running" && run.state !== "cancel_requested") {
      fail(409, "runtime_state_conflict", `cancel event arrived while ${run.state}`);
    }
    const canceled = store.transition({
      userId,
      executionId,
      expectedRevision: run.revision,
      expectedStates: [run.state],
      nextState: "canceled",
      patch: { endedAt: now },
      now,
    });
    if (!canceled) fail(409, "runtime_state_conflict", "runtime execution was already claimed");
    return canceled;
  }

  if (run.state === "cancel_requested") {
    return settleUnknown(
      store,
      run,
      "cancel_race",
      `Provider reported ${event.status} while cancellation was pending; outcome is unknown`,
      now,
    );
  }
  if (run.state !== "running") {
    fail(409, "runtime_state_conflict", `terminal event arrived while ${run.state}`);
  }

  if (event.status === "failed") {
    const failed = store.transition({
      userId,
      executionId,
      expectedRevision: run.revision,
      expectedStates: ["running"],
      nextState: "failed",
      patch: {
        result: boundRuntimeResult(
          { errorCode: event.errorCode, error: event.error },
          now,
        ),
        errorCode: boundedErrorCode(event.errorCode),
        error: boundedText(event.error, RUNTIME_RESULT_ERROR_LIMIT),
        endedAt: now,
      },
      now,
    });
    if (!failed) fail(409, "runtime_state_conflict", "runtime execution was already claimed");
    return failed;
  }

  if (event.status !== "succeeded") {
    fail(400, "runtime_event_invalid", "terminal event is missing a status");
  }

  let outcome: ProviderAdapterResult;
  try {
    outcome = await adapter.collect(event.nativeRunId);
  } catch (cause) {
    const current = store.get(userId, executionId);
    if (!current) fail(404, "runtime_execution_not_found", "runtime execution not found");
    if (isTerminalRuntimeState(current.state)) return current;
    const detail = cause instanceof Error ? cause.message : "adapter collect threw";
    return settleUnknown(
      store,
      current,
      "result_collection_outcome_unknown",
      `Provider reported success but its result could not be collected: ${detail}`,
      now,
    );
  }
  const result = boundRuntimeResult(outcome, now);
  const succeeded = store.transition({
    userId,
    executionId,
    expectedRevision: run.revision,
    expectedStates: ["running"],
    nextState: "succeeded",
    patch: { result, endedAt: now },
    now,
  });
  if (!succeeded) {
    const current = store.get(userId, executionId);
    if (!current) fail(404, "runtime_execution_not_found", "runtime execution not found");
    if (isTerminalRuntimeState(current.state)) return current;
    if (current.state === "cancel_requested") {
      return settleUnknown(
        store,
        current,
        "cancel_race",
        "Provider reported success while cancellation was pending; outcome is unknown",
        now,
      );
    }
    fail(409, "runtime_state_conflict", "runtime execution was already claimed");
  }
  return succeeded;
}
