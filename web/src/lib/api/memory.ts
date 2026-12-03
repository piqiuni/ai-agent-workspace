import type {
  MemoryApplyInput,
  MemoryApplyReceipt,
  MemoryDiffIntent,
  MemoryEntryStaleApplyInput,
  MemoryEntryStaleApplyReceipt,
  MemoryEntryStaleIntent,
  MemoryIndexResponse,
  MemoryScopeResponse,
  UserMemoryIndexApplyInput,
  UserMemoryIndexApplyReceipt,
  UserMemoryIndexDiffIntent,
  UserMemoryIndexHistoryResponse,
  UserMemoryIndexRollbackInput,
  UserMemoryIndexRollbackReceipt,
  UserMemoryIndexResponse,
} from './types';
import { request, jsonBody, ApiError } from './core';

export const memoryApi = {
  async workspaceMemory(id: string): Promise<MemoryScopeResponse> {
    return request<MemoryScopeResponse>(`/workspaces/${encodeURIComponent(id)}/memory`);
  },

  async memoryIndex(
    query: { projectId?: string; hostId?: string; provider?: string; q?: string; limit?: number },
  ): Promise<MemoryIndexResponse> {
    const params: string[] = [];
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      params.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    const suffix = params.length > 0 ? `?${params.join('&')}` : '';
    return request<MemoryIndexResponse>(`/memory/index${suffix}`);
  },

  async workspaceMemoryDiffIntent(
    id: string,
    document: 'PROJECT_MEMORY.md',
    content: string,
  ): Promise<MemoryDiffIntent> {
    try {
      return await request<MemoryDiffIntent>(
        `/workspaces/${encodeURIComponent(id)}/memory/diff-intent`,
        jsonBody({ document, content }),
      );
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        String(cause.code) === 'memory_write_blocked'
      ) {
        const intent = cause.payload?.intent as MemoryDiffIntent | undefined;
        if (intent) return intent;
      }
      throw cause;
    }
  },

  async workspaceMemoryApply(id: string, input: MemoryApplyInput): Promise<MemoryApplyReceipt> {
    return request<MemoryApplyReceipt>(
      `/workspaces/${encodeURIComponent(id)}/memory/apply`,
      jsonBody(input),
    );
  },

  async workspaceMemoryEntryStaleIntent(
    id: string,
    entryId: string,
    input: { reason?: string; line?: number },
  ): Promise<MemoryEntryStaleIntent> {
    try {
      return await request<MemoryEntryStaleIntent>(
        `/workspaces/${encodeURIComponent(id)}/memory/entries/${encodeURIComponent(
          entryId,
        )}/stale-intent`,
        jsonBody(input),
      );
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.status === 409 &&
        String(cause.code) === 'memory_write_blocked'
      ) {
        const intent = cause.payload?.intent as MemoryEntryStaleIntent | undefined;
        if (intent) return intent;
      }
      throw cause;
    }
  },

  async workspaceMemoryEntryStaleApply(
    id: string,
    entryId: string,
    input: MemoryEntryStaleApplyInput,
  ): Promise<MemoryEntryStaleApplyReceipt> {
    return request<MemoryEntryStaleApplyReceipt>(
      `/workspaces/${encodeURIComponent(id)}/memory/entries/${encodeURIComponent(
        entryId,
      )}/stale-apply`,
      jsonBody(input),
    );
  },

  async userMemoryIndex(
    query: { projectId?: string; hostId?: string; provider?: string; q?: string; limit?: number } = {},
  ): Promise<UserMemoryIndexResponse> {
    const params: string[] = [];
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      params.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    const suffix = params.length > 0 ? `?${params.join('&')}` : '';
    return request<UserMemoryIndexResponse>(`/memory/user-index${suffix}`);
  },

  async userMemoryIndexDiffIntent(): Promise<UserMemoryIndexDiffIntent> {
    return request<UserMemoryIndexDiffIntent>('/memory/user-index/diff-intent', jsonBody({}));
  },

  async userMemoryIndexApply(input: UserMemoryIndexApplyInput): Promise<UserMemoryIndexApplyReceipt> {
    return request<UserMemoryIndexApplyReceipt>('/memory/user-index/apply', jsonBody(input));
  },

  async userMemoryIndexHistory(): Promise<UserMemoryIndexHistoryResponse> {
    return request<UserMemoryIndexHistoryResponse>('/memory/user-index/history');
  },

  async userMemoryIndexRollback(
    input: UserMemoryIndexRollbackInput,
  ): Promise<UserMemoryIndexRollbackReceipt> {
    return request<UserMemoryIndexRollbackReceipt>('/memory/user-index/rollback', jsonBody(input));
  },
};
