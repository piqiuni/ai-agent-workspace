import type {
  CodexWorkerCheckReceipt,
  CodexWorkerDiff,
  CodexWorkerLog,
  CodexWorkerReview,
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
    return request<CodexWorkerLog>(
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
    return request<{ ok: boolean; mode: 'start' | 'queue'; turnId: string | null }>(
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
    return request<{ ok: true; cleanedAt: number; branch: string; removed: boolean }>(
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

  async createWorkerReview(
    delegationId: string,
    executionId: string,
  ): Promise<{ review: CodexWorkerReview }> {
    return request<{ review: CodexWorkerReview }>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/review`,
      { method: 'POST' },
    );
  },

  async workerReview(
    delegationId: string,
    executionId: string,
  ): Promise<{ review: CodexWorkerReview }> {
    return request<{ review: CodexWorkerReview }>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/review`,
    );
  },

  async confirmWorkerReview(
    delegationId: string,
    executionId: string,
    input: {
      reviewId: string;
      expectedTreeHash: string;
      expectedSourceHead: string;
      expectedWorkerHead: string;
    },
  ): Promise<{ review: CodexWorkerReview }> {
    return request<{ review: CodexWorkerReview }>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/review/confirm`,
      jsonBody({ confirm: true, ...input }),
    );
  },

  async abandonWorkerReview(
    delegationId: string,
    executionId: string,
    reviewId: string,
  ): Promise<{ review: CodexWorkerReview }> {
    return request<{ review: CodexWorkerReview }>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/review/abandon`,
      jsonBody({ reviewId }),
    );
  },

  async createWorkerReviewCandidate(
    delegationId: string,
    executionId: string,
    reviewId: string,
  ): Promise<{ review: CodexWorkerReview }> {
    return request<{ review: CodexWorkerReview }>(
      `/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        executionId,
      )}/review/candidate`,
      jsonBody({ reviewId }),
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
