import type { ProviderAdapter, ProviderCancelOutcome } from "./adapter.js";
import { fail, isTerminalRuntimeState } from "./lifecycle.js";
import { settleUnknown } from "./reconcile.js";
import type { DelegationRuntimeRun, DelegationRuntimeStore } from "./store.js";

export async function requestRuntimeCancellation(
  store: DelegationRuntimeStore,
  adapter: ProviderAdapter,
  userId: string,
  executionId: string,
  now = Date.now(),
): Promise<DelegationRuntimeRun> {
  const run = store.get(userId, executionId);
  if (!run) fail(404, "runtime_execution_not_found", "runtime execution not found");
  if (isTerminalRuntimeState(run.state)) {
    fail(409, "runtime_already_terminal", `runtime execution is already ${run.state}`);
  }
  // Cancellation is a one-shot transition. Once it is pending, retries only
  // observe that state and must not issue another Provider write.
  if (run.state === "cancel_requested") return run;

  if (run.state === "queued") {
    const canceled = store.transition({
      userId,
      executionId,
      expectedRevision: run.revision,
      expectedStates: ["queued"],
      nextState: "canceled",
      patch: { cancelEpoch: run.cancelEpoch + 1, endedAt: now },
      now,
    });
    if (!canceled) {
      fail(409, "runtime_state_conflict", "runtime execution was already claimed");
    }
    return canceled;
  }

  const requested = store.transition({
    userId,
    executionId,
    expectedRevision: run.revision,
    expectedStates: [run.state],
    nextState: "cancel_requested",
    patch: { cancelEpoch: run.cancelEpoch + 1 },
    now,
  });
  if (!requested) {
    fail(409, "runtime_state_conflict", "runtime execution was already claimed");
  }

  // The start call may still return a native run ID. Leave cancellation pending
  // until that response can be canceled or restart recovery marks it unknown.
  if (requested.state === "cancel_requested" && !requested.nativeRunId) {
    return requested;
  }

  let outcome: ProviderCancelOutcome;
  try {
    outcome = await adapter.cancel(requested.nativeRunId!);
  } catch {
    outcome = "unknown";
  }
  const current = store.get(userId, executionId);
  if (!current) fail(404, "runtime_execution_not_found", "runtime execution not found");
  if (isTerminalRuntimeState(current.state)) return current;
  if (outcome !== "acknowledged") {
    return settleUnknown(
      store,
      current,
      "cancel_outcome_unknown",
      `Provider cancellation returned ${outcome}; the run must not be replayed`,
      now,
    );
  }
  return current;
}
