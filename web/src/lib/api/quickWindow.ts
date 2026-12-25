import { jsonBody, request, requestWithTimeout } from './core';
import type {
  CreateQuickWindowSessionInput,
  CreateQuickWindowSessionResponse,
  QuickWindowBootstrapResponse,
  QuickWindowHistoryItem,
  QuickWindowSettings,
} from './types/quickWindow';

export const quickWindowApi = {
  quickWindowBootstrap: (): Promise<QuickWindowBootstrapResponse> =>
    requestWithTimeout('/quick-window/bootstrap', {}, 8_000),

  quickWindowSettings: (): Promise<{ settings: QuickWindowSettings }> =>
    requestWithTimeout('/quick-window/settings'),

  updateQuickWindowSettings: (
    patch: Partial<QuickWindowSettings>,
  ): Promise<{ settings: QuickWindowSettings }> =>
    requestWithTimeout('/quick-window/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  createQuickWindowSession: (
    input: CreateQuickWindowSessionInput,
  ): Promise<CreateQuickWindowSessionResponse> =>
    request('/quick-window/sessions', jsonBody(input)),

  quickWindowHistory: (
    q = '',
    limit = 100,
  ): Promise<{ items: QuickWindowHistoryItem[]; total: number }> => {
    const query = new URLSearchParams();
    if (q.trim()) query.set('q', q.trim());
    query.set('limit', String(limit));
    return requestWithTimeout(`/quick-window/history?${query.toString()}`);
  },

  promoteQuickWindowHistory: (
    identityKey: string,
    target: { workspaceId?: string | null; projectId?: string | null },
  ): Promise<{ state: unknown }> =>
    request(`/quick-window/history/${encodeURIComponent(identityKey)}/promote`, jsonBody(target)),

  deleteQuickWindowHistory: (identityKey: string): Promise<{ deleted: true; identityKey: string }> =>
    request(`/quick-window/history/${encodeURIComponent(identityKey)}`, { method: 'DELETE' }),

  pruneQuickWindowHistory: (olderThanDays?: number): Promise<{ deletedCount: number }> => {
    const query =
      typeof olderThanDays === 'number'
        ? `?olderThanDays=${encodeURIComponent(String(olderThanDays))}`
        : '';
    return request(`/quick-window/history${query}`, { method: 'DELETE' });
  },
};
