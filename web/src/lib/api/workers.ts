import type {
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
    offset = 0,
  ): Promise<{ stream: string; offset: number; bytes: number; text: string }> {
    return request(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/logs?stream=${stream}&offset=${offset}`,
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

  async workerSupervisor(): Promise<WorkerSupervisorStatus> {
    return request<WorkerSupervisorStatus>('/worker-supervisor');
  },

  async setWorkerSupervisor(input: {
    enabled: boolean;
    maxWorkers?: number;
    maxTokens?: number;
    maxWallMs?: number;
  }): Promise<WorkerSupervisorStatus> {
    return request<WorkerSupervisorStatus>('/worker-supervisor', jsonBody(input));
  },
};
