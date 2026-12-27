import type { ApiErrorCode } from '../../../../server/src/contracts.js';
import type { FileHit, HostDirectoryListing, MediaRef } from './types';
import {
  csrfAuthHeaders,
  fetchCsrfToken,
  fetchHubStream,
  hubUrl,
  parseApiError,
  request,
} from './core';

export function mediaUrlOf(hostId: string, media: string): string {
  return hubUrl(
    `/hosts/${encodeURIComponent(hostId)}/media?${new URLSearchParams({ media })}`,
  );
}

export const mediaApi = {
  async files(
    hostId: string,
    sessionId: string,
    query: string,
    cwd?: string | null,
  ): Promise<{ files: FileHit[] }> {
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    if (cwd && cwd.trim()) params.set('cwd', cwd.trim());
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return request<{ files: FileHit[] }>(
      `/hosts/${encodeURIComponent(hostId)}/sessions/${encodeURIComponent(sessionId)}/files${suffix}`,
    );
  },

  async searchWorkspaceEntries(
    hostId: string,
    options: {
      cwd?: string | null;
      workspaceId?: string | null;
      q?: string;
      kind?: 'all' | 'file' | 'dir';
      limit?: number;
    },
  ): Promise<{ entries: FileHit[]; files: FileHit[]; root?: string | null }> {
    const params = new URLSearchParams();
    if (options.cwd && options.cwd.trim()) params.set('cwd', options.cwd.trim());
    if (options.workspaceId && options.workspaceId.trim()) params.set('workspaceId', options.workspaceId.trim());
    if (options.q && options.q.trim()) params.set('q', options.q.trim());
    if (options.kind && options.kind !== 'all') params.set('kind', options.kind);
    if (typeof options.limit === 'number' && options.limit > 0) params.set('limit', String(options.limit));
    const suffix = params.size > 0 ? `?${params.toString()}` : '';
    return request<{ entries: FileHit[]; files: FileHit[]; root?: string | null }>(
      `/hosts/${encodeURIComponent(hostId)}/workspace-entries${suffix}`,
    );
  },

  async listHostFiles(
    hostId: string,
    dirPath?: string | null,
    query?: string,
    limit?: number,
  ): Promise<HostDirectoryListing> {
    const params = new URLSearchParams();
    if (dirPath && dirPath.trim()) params.set('path', dirPath.trim());
    if (query && query.trim()) params.set('q', query.trim());
    if (typeof limit === 'number' && limit > 0) params.set('limit', String(limit));
    const suffix = params.toString() ? `?${params.toString()}` : '';
    return request<HostDirectoryListing>(`/hosts/${encodeURIComponent(hostId)}/files${suffix}`);
  },

  async fileText(
    hostId: string,
    media: string,
  ): Promise<{ text: string; bytes: number; name?: string; mime?: string }> {
    return request<{ text: string; bytes: number; name?: string; mime?: string }>(
      `/hosts/${encodeURIComponent(hostId)}/file?${new URLSearchParams({ media })}`,
    );
  },

  async mountMedia(
    hostId: string,
    path: string,
    cwd?: string | null,
    workspaceId?: string | null,
  ): Promise<MediaRef> {
    return request<MediaRef>(`/hosts/${encodeURIComponent(hostId)}/media/mount`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, cwd, workspaceId }),
    });
  },

  async revealLocalFile(
    hostId: string,
    path: string,
    cwd?: string | null,
    workspaceId?: string | null,
  ): Promise<{ ok: boolean; path: string }> {
    return request<{ ok: boolean; path: string }>(
      `/hosts/${encodeURIComponent(hostId)}/files/reveal`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, cwd, workspaceId }),
      },
    );
  },

  async openLocalFileDefault(
    hostId: string,
    path: string,
    cwd?: string | null,
    workspaceId?: string | null,
  ): Promise<{ ok: boolean; path: string }> {
    return request<{ ok: boolean; path: string }>(
      `/hosts/${encodeURIComponent(hostId)}/files/open-default`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, cwd, workspaceId }),
      },
    );
  },

  async legacyFileText(
    hostId: string,
    path: string,
    cwd?: string | null,
  ): Promise<{ text: string; bytes: number }> {
    const query = new URLSearchParams({ path, legacy: '1' });
    if (cwd) query.set('cwd', cwd);
    return request<{ text: string; bytes: number }>(
      `/hosts/${encodeURIComponent(hostId)}/file?${query.toString()}`,
    );
  },

  async uploadMedia(hostId: string, file: File, retried = false): Promise<MediaRef> {
    const body = new FormData();
    body.set('file', file);
    const response = await fetchHubStream(
      `/hosts/${encodeURIComponent(hostId)}/media`,
      {
        method: 'POST',
        body,
        headers: csrfAuthHeaders(),
      },
    );
    if (!response.ok) {
      const error = await parseApiError(response);
      if (
        !retried &&
        response.status === 403 &&
        error.code === ('csrf_token_invalid' as ApiErrorCode)
      ) {
        await fetchCsrfToken();
        return this.uploadMedia(hostId, file, true);
      }
      throw error;
    }
    return await response.json() as MediaRef;
  },
};
