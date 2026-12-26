import type {
  TaskAvailability,
  TaskKind,
  TaskItem,
  TaskSourceFreshness,
  TaskState,
} from '../../../../server/src/taskProjection.js';
import { request } from './core';

export type {
  TaskAvailability,
  TaskKind,
  TaskItem,
  TaskSourceFreshness,
  TaskState,
} from '../../../../server/src/taskProjection.js';

export interface TaskListQuery {
  state?: TaskState;
  kind?: TaskKind;
  hostId?: string;
  limit?: number;
  cursor?: string;
}

export interface TasksResponse {
  tasks: TaskItem[];
  nextCursor: string | null;
  generatedAt?: number;
  /** Optional additive field; the current route only exposes a cursor. */
  total?: number;
}

export type TaskOperationOutcome = 'accepted' | 'rejected' | 'outcome_unknown';

export interface TaskOperation {
  operationId: string;
  action: 'cancel_delegation_runtime';
  outcome: TaskOperationOutcome;
  providerCode: string | null;
  createdAt: number;
  settledAt: number;
}

export interface TaskOperationsResponse {
  taskId: string;
  operations: TaskOperation[];
}

export const tasksApi = {
  async listTasks(query: TaskListQuery = {}): Promise<TasksResponse> {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') params.set(key, String(value));
    }
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<TasksResponse>(`/tasks${suffix}`);
  },

  async taskOperations(taskId: string, limit = 20): Promise<TaskOperationsResponse> {
    const params = new URLSearchParams({ limit: String(limit) });
    return request<TaskOperationsResponse>(
      `/tasks/${encodeURIComponent(taskId)}/operations?${params.toString()}`,
    );
  },

  async clearFailedTasks(hostId?: string): Promise<{
    ok: boolean;
    clearedFailures: number;
    clearedActivity: number;
  }> {
    return request('/tasks/clear-failed', {
      method: 'POST',
      body: JSON.stringify(hostId ? { hostId } : {}),
    });
  },
};
