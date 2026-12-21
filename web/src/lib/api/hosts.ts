import type {
  Host,
  HostConfigInventory,
  HostEventsResponse,
  HostInput,
  HostProviderAuthMatrix,
  HostRecommendationsResponse,
  HostResponse,
  HostTelemetryResponse,
  HostsResponse,
  PaseoImportResult,
  ProbeResult,
  ProviderAuthRefreshSummary,
  ProviderAuthRefreshTarget,
  SshConfigImportResult,
} from './types';
import { request, jsonBody } from './core';

export const hostsApi = {
  async sshConfigHosts(): Promise<SshConfigImportResult> {
    return request<SshConfigImportResult>('/ssh-config/hosts');
  },

  async hosts(): Promise<HostsResponse> {
    return request<HostsResponse>('/hosts');
  },

  async ensureLocalHost(): Promise<{ host: Host; created: boolean; restored: boolean }> {
    return request<{ host: Host; created: boolean; restored: boolean }>('/hosts/local-default', {
      method: 'POST',
    });
  },

  async hostEvents(limit = 50): Promise<HostEventsResponse> {
    return request<HostEventsResponse>(`/hosts/events?limit=${limit}`);
  },

  async createHost(input: HostInput): Promise<HostResponse> {
    return request<HostResponse>('/hosts', jsonBody(input));
  },

  async updateHost(id: string, input: Partial<HostInput>): Promise<HostResponse> {
    return request<HostResponse>(`/hosts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  },

  async deleteHost(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/hosts/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async probeHost(id: string, options: { signal?: AbortSignal } = {}): Promise<ProbeResult> {
    return request<ProbeResult>(
      `/hosts/${encodeURIComponent(id)}/probe`,
      { method: 'POST', signal: options.signal },
    );
  },

  async hostTelemetry(
    id: string,
    opts?: {
      fresh?: boolean;
      ttlMs?: number;
      staleWhileRevalidate?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<HostTelemetryResponse> {
    const params = new URLSearchParams();
    if (opts?.fresh) params.set('fresh', '1');
    if (opts?.staleWhileRevalidate) params.set('swr', '1');
    if (opts?.ttlMs !== undefined && Number.isFinite(opts.ttlMs)) {
      params.set('ttlMs', String(Math.round(opts.ttlMs)));
    }
    const qs = params.toString();
    return request<HostTelemetryResponse>(
      `/hosts/${encodeURIComponent(id)}/telemetry${qs ? `?${qs}` : ''}`,
      { signal: opts?.signal },
    );
  },

  async hostConfigInventory(
    id: string,
    options: { validate?: boolean } = {},
  ): Promise<HostConfigInventory> {
    const query = options.validate ? '?validate=1' : '';
    return request<HostConfigInventory>(
      `/hosts/${encodeURIComponent(id)}/config/inventory${query}`,
    );
  },

  async hostRecommendations(): Promise<HostRecommendationsResponse> {
    return request<HostRecommendationsResponse>('/hosts/recommendation');
  },

  /** Passive matrix: returns only cached CLI results and never probes. */
  async hostProviderAuth(): Promise<HostProviderAuthMatrix> {
    return request<HostProviderAuthMatrix>('/hosts/provider-auth');
  },

  /** Explicit bounded refresh of selected Host/Provider pairs. */
  async refreshHostProviderAuth(
    targets: ProviderAuthRefreshTarget[],
  ): Promise<ProviderAuthRefreshSummary> {
    return request<ProviderAuthRefreshSummary>('/hosts/provider-auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targets }),
    });
  },

  /** Zero-destructive read-only import of local Paseo workspaces & session titles. */
  async importPaseoHost(id: string): Promise<PaseoImportResult> {
    return request<PaseoImportResult>(
      `/hosts/${encodeURIComponent(id)}/import-paseo`,
      { method: 'POST' },
    );
  },
};
