import { jsonBody, request } from './core';
import type {
  UsageHostsQuery,
  UsageHostsResponse,
  UsageOverviewQuery,
  UsageOverviewResponse,
  UsageSessionDetailResponse,
  UsageSessionsQuery,
  UsageSessionsResponse,
  UsageSettingsResponse,
  UsageSettingsUpdateResponse,
  UsageSyncRequest,
  UsageSyncResponse,
  UsageUserSettings,
} from './types/usage';

function buildOverviewPath(query: UsageOverviewQuery = {}): string {
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  if (query.hostId) params.set('hostId', query.hostId);
  if (query.provider) params.set('provider', query.provider);
  if (query.model) params.set('model', query.model);
  const qs = params.toString();
  return qs ? `/usage/overview?${qs}` : '/usage/overview';
}

function buildHostsPath(query: UsageHostsQuery = {}): string {
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  const qs = params.toString();
  return qs ? `/usage/hosts?${qs}` : '/usage/hosts';
}

function buildSessionsPath(query: UsageSessionsQuery = {}): string {
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  if (query.hostId) params.set('hostId', query.hostId);
  if (query.provider) params.set('provider', query.provider);
  if (query.model) params.set('model', query.model);
  if (query.q && query.q.trim()) params.set('q', query.q.trim());
  if (query.sort) params.set('sort', query.sort);
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    params.set('limit', String(Math.max(1, Math.min(200, Math.floor(query.limit)))));
  }
  if (typeof query.offset === 'number' && Number.isFinite(query.offset)) {
    params.set('offset', String(Math.max(0, Math.floor(query.offset))));
  }
  const qs = params.toString();
  return qs ? `/usage/sessions?${qs}` : '/usage/sessions';
}

/**
 * ADR 0028 §3: Cross-host usage ledger, quota remaining, incremental sync,
 * and pricing/budget settings API client.
 */
export const usageApi = {
  usageOverview: (query: UsageOverviewQuery = {}) =>
    request<UsageOverviewResponse>(buildOverviewPath(query)),
  usageHosts: (query: UsageHostsQuery = {}) =>
    request<UsageHostsResponse>(buildHostsPath(query)),
  usageSessions: (query: UsageSessionsQuery = {}) =>
    request<UsageSessionsResponse>(buildSessionsPath(query)),
  usageSessionDetail: (hostId: string, sessionId: string) =>
    request<UsageSessionDetailResponse>(
      `/usage/session/${encodeURIComponent(hostId)}/${encodeURIComponent(sessionId)}`,
    ),
  usageSync: (payload: UsageSyncRequest = {}) =>
    request<UsageSyncResponse>('/usage/sync', jsonBody(payload)),
  usageSettings: () => request<UsageSettingsResponse>('/usage/settings'),
  updateUsageSettings: (settings: UsageUserSettings) =>
    request<UsageSettingsUpdateResponse>('/usage/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    }),
};
