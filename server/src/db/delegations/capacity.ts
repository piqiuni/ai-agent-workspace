import {
  DEFAULT_DELEGATION_ADMISSION_LIMITS,
  DelegationAdmissionError,
} from "../../delegationAdmission.js";
import { db } from "../core.js";

export function assertDelegationRuntimeCapacity(
  userId: string,
  hostId: string,
  workspaceId: string,
): void {
  const usage = db.prepare(
    `WITH active_executions AS (
       SELECT delegation.id, delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_runs AS legacy
         ON legacy.user_id = delegation.user_id AND legacy.delegation_id = delegation.id
       WHERE delegation.user_id = ?
         AND (
           legacy.status IN ('queued', 'running')
           OR legacy.error_code = 'operation_outcome_unknown'
         )
       UNION
       SELECT delegation.id, delegation.target_host_id, delegation.target_workspace_id
       FROM delegations AS delegation
       JOIN delegation_runtime_runs AS runtime
         ON runtime.user_id = delegation.user_id AND runtime.delegation_id = delegation.id
       WHERE delegation.user_id = ?
         AND runtime.state IN ('queued', 'dispatching', 'running', 'cancel_requested', 'outcome_unknown')
     )
     SELECT COUNT(*) AS global_count,
            SUM(CASE WHEN target_host_id = ? THEN 1 ELSE 0 END) AS host_count,
            SUM(CASE WHEN target_workspace_id = ? THEN 1 ELSE 0 END) AS workspace_count
     FROM active_executions`,
  ).get(userId, userId, hostId, workspaceId) as {
    global_count: number;
    host_count: number | null;
    workspace_count: number | null;
  };
  if (Number(usage.global_count) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxParallel) {
    throw new DelegationAdmissionError("global_capacity");
  }
  if (Number(usage.host_count ?? 0) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerHost) {
    throw new DelegationAdmissionError("host_capacity");
  }
  if (Number(usage.workspace_count ?? 0) >= DEFAULT_DELEGATION_ADMISSION_LIMITS.maxPerWorkspace) {
    throw new DelegationAdmissionError("workspace_capacity");
  }
}
