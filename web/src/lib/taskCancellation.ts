import {
  ApiError,
  type DelegationRuntimeResponse,
  type TaskItem,
  type TaskOperationOutcome,
} from './api';

const RUNTIME_CANCEL_PATH =
  /^\/api\/delegations\/([^/]+)\/runtime\/([^/]+)\/cancel\/?$/;

export interface TaskRuntimeCancelTarget {
  delegationId: string;
  executionId: string;
}

export interface TaskCancelFeedback {
  taskId: string;
  outcome: TaskOperationOutcome;
  providerCode: string | null;
  message: string | null;
}

export interface TaskCancelDependencies {
  cancelDelegationRuntime(
    delegationId: string,
    executionId: string,
  ): Promise<DelegationRuntimeResponse>;
  refreshTasks(): void | Promise<void>;
}

/**
 * The server owns allowedActions, but this destructive UI is deliberately
 * narrower: only a reachable running delegation gets a Stop control.
 */
export function taskRuntimeCancelTarget(task: TaskItem): TaskRuntimeCancelTarget | null {
  if (
    task.kind !== 'delegation_run'
    || task.state !== 'running'
    || task.availability !== 'reachable'
  ) {
    return null;
  }
  const action = task.allowedActions.find(
    (candidate) =>
      candidate.id === 'cancel_delegation_runtime' && candidate.method === 'POST',
  );
  if (!action) return null;
  const match = RUNTIME_CANCEL_PATH.exec(action.path);
  if (!match) return null;
  try {
    const delegationId = decodeURIComponent(match[1]!);
    const executionId = decodeURIComponent(match[2]!);
    return delegationId && executionId ? { delegationId, executionId } : null;
  } catch {
    return null;
  }
}

function outcomeFromError(cause: unknown): TaskOperationOutcome {
  return cause instanceof ApiError
    && (cause.code === 'operation_outcome_unknown'
      || cause.payload?.state === 'outcome_unknown')
    ? 'outcome_unknown'
    : 'rejected';
}

/**
 * The write is reachable only through this explicit call. Task refresh runs for
 * both accepted and rejected server outcomes so stale allowed actions disappear.
 */
export async function cancelTaskRuntime(
  task: TaskItem,
  dependencies: TaskCancelDependencies,
): Promise<TaskCancelFeedback | null> {
  const target = taskRuntimeCancelTarget(task);
  if (!target) return null;

  let feedback: TaskCancelFeedback;
  try {
    const result = await dependencies.cancelDelegationRuntime(
      target.delegationId,
      target.executionId,
    );
    const execution = result.execution;
    feedback = {
      taskId: task.id,
      outcome: execution?.state === 'outcome_unknown' ? 'outcome_unknown' : 'accepted',
      providerCode: execution?.errorCode ?? null,
      message: null,
    };
  } catch (cause) {
    feedback = {
      taskId: task.id,
      outcome: outcomeFromError(cause),
      providerCode: cause instanceof ApiError ? cause.code : null,
      message: cause instanceof Error ? cause.message : null,
    };
  }

  try {
    await dependencies.refreshTasks();
  } catch {
    // The task loader owns the visible refresh error.
  }
  return feedback;
}
