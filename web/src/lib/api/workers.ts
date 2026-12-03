import type {
  CodexWorkerCheckReceipt,
  CodexWorkerDiff,
  CodexWorkerLog,
  CodexWorkerSnapshot,
  WorkerSupervisorStatus,
} from './types';
import { jsonBody, request } from './core';

export const workersApi = {
  async workers(): Promise<{ workers: CodexWorkerSnapshot[] }> {
    return request<{ workers: CodexWorkerSnapshot[] }>('/workers');
  },

  async worker(delegationId: string): Promise<CodexWorkerSnapshot> {
    return request<CodexWorkerSnapshot>(
      `/delegations/${encodeURIComponent(delegationId)}/worker`,
    );
  },

  async startWorker(
    delegationId: string,
    taskPrompt: string,
  ): Promise<CodexWorkerSnapshot> {
    return request<CodexWorkerSnapshot>(
      `/delegations/${encodeURIComponent(delegationId)}/worker`,
      jsonBody({ taskPrompt, mode: 'semi-auto' }),
    );
  },

  async workerLog(
    delegationId: string,
    executionId: string,
    stream: 'stdout' | 'stderr' | 'result',
    options: { offset?: number; limit?: number; tail?: boolean } = {},
  ): Promise<CodexWorkerLog> {
    const query = new URLSearchParams();
    query.set('stream', stream);
    query.set('offset', String(options.offset ?? 0));
    if (options.limit !== undefined) query.set('limit', String(options.limit));
    if (options.tail) query.set('tail', '1');
    return request(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/logs?${query.toString()}`,
    );
  },

  async cancelWorker(
    delegationId: string,
    executionId: string,
  ): Promise<CodexWorkerSnapshot> {
    return request<CodexWorkerSnapshot>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/cancel`,
      { method: 'POST' },
    );
  },

  async reinjectWorkerSummary(
    delegationId: string,
    executionId: string,
  ): Promise<{ ok: boolean; mode: 'start' | 'queue'; turnId: string | null }> {
    return request(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/reinject`,
      { method: 'POST' },
    );
  },

  async cleanupWorkerWorktree(
    delegationId: string,
    executionId: string,
  ): Promise<{ ok: true; cleanedAt: number; branch: string; removed: boolean }> {
    return request(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/worktree`,
      { method: 'DELETE' },
    );
  },

  async workerDiff(
    delegationId: string,
    executionId: string,
  ): Promise<CodexWorkerDiff> {
    return request<CodexWorkerDiff>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/diff`,
    );
  },

  async runWorkerCheck(
    delegationId: string,
    executionId: string,
    check: 'typecheck' | 'unit',
  ): Promise<CodexWorkerCheckReceipt> {
    return request(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/checks`,
      jsonBody({ check }),
    );
  },

  async workerSupervisor(): Promise<WorkerSupervisorStatus> {
    return request<WorkerSupervisorStatus>('/worker-supervisor');
  },

  async setWorkerSupervisor(input: {
    enabled: boolean;
    maxWorkers?: number;
    maxRuns?: number;
    maxTokens?: number;
    maxWallMs?: number;
  }): Promise<WorkerSupervisorStatus> {
    return request<WorkerSupervisorStatus>('/worker-supervisor', jsonBody(input));
  },
};
