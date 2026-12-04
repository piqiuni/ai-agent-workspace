import type { DelegationQueueExecutionStatus } from "../../contracts.js";
import { listDelegationRuns } from "./runs.js";
import { listDelegationRuntimeRuns } from "./runtime.js";

function mergeDelegationQueueExecutionStatus(
  current: DelegationQueueExecutionStatus | undefined,
  incoming: DelegationQueueExecutionStatus,
): DelegationQueueExecutionStatus {
  if (!current) return incoming;
  if (current === "outcome_unknown" || incoming === "outcome_unknown") {
    return "outcome_unknown";
  }
  const reservesCapacity = (status: DelegationQueueExecutionStatus): boolean =>
    status === "queued"
    || status === "dispatching"
    || status === "running"
    || status === "cancel_requested";
  if (reservesCapacity(incoming)) return incoming;
  if (reservesCapacity(current)) return current;
  return incoming;
}

export function listDelegationQueueExecutionStatuses(
  userId: string,
): Map<string, DelegationQueueExecutionStatus> {
  const statuses = new Map<string, DelegationQueueExecutionStatus>();
  for (const run of listDelegationRuns(userId)) {
    const status = run.errorCode === "operation_outcome_unknown"
      ? "outcome_unknown"
      : run.status;
    statuses.set(
      run.delegationId,
      mergeDelegationQueueExecutionStatus(statuses.get(run.delegationId), status),
    );
  }
  for (const run of listDelegationRuntimeRuns(userId)) {
    statuses.set(
      run.delegationId,
      mergeDelegationQueueExecutionStatus(statuses.get(run.delegationId), run.state),
    );
  }
  return statuses;
}
