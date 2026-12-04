import { fail } from "./lifecycle.js";
import { boundedText, RUNTIME_RESULT_ERROR_LIMIT } from "./results.js";
import type { DelegationRuntimeRun, DelegationRuntimeStore } from "./store.js";

/**
 * Record an unknown Provider outcome. The run is never replayed; the only
 * permitted transition is the CAS move to `outcome_unknown`.
 */
export function settleUnknown(
  store: DelegationRuntimeStore,
  run: DelegationRuntimeRun,
  errorCode: string,
  message: string,
  now: number,
): DelegationRuntimeRun {
  const bounded = boundedText(message, RUNTIME_RESULT_ERROR_LIMIT);
  const next = store.transition({
    userId: run.userId,
    executionId: run.executionId,
    expectedRevision: run.revision,
    expectedStates: [run.state],
    nextState: "outcome_unknown",
    patch: { errorCode, error: bounded, endedAt: now },
    now,
  });
  if (!next) {
    fail(
      409,
      "runtime_state_conflict",
      "runtime state changed before the unknown outcome could be recorded",
    );
  }
  return next;
}
