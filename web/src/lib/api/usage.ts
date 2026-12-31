import { jsonBody, request } from './core';
import type {
  UsageHostsQuery,
  UsageHostsResponse,
  UsageOverviewQuery,
  UsageOverviewResponse,
  UsagePricingRefreshRequest,
  UsagePricingRefreshResponse,
  RelayQuotaListResponse,
  RelayQuotaUpdateRequest,
  UsageSessionDetailResponse,
  UsageSessionsQuery,
  UsageSessionsResponse,
  UsageSettingsResponse,
  UsageSettingsUpdateResponse,
  UsageSpeedSnapshot,
  UsageSyncRequest,
  UsageSyncResponse,
  UsageUserSettings,
} from './types/usage';

function appendTimeZoneParams(
  params: URLSearchParams,
  query: { tzOffsetMinutes?: number; tzName?: string },
): void {
  if (typeof query.tzOffsetMinutes === 'number' && Number.isFinite(query.tzOffsetMinutes)) {
    params.set('tzOffsetMinutes', String(Math.round(query.tzOffsetMinutes)));
  }
  if (query.tzName && query.tzName.trim()) {
    params.set('tzName', query.tzName.trim());
  }
}

function buildOverviewPath(query: UsageOverviewQuery = {}): string {
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  if (query.hostId) params.set('hostId', query.hostId);
  if (query.provider) params.set('provider', query.provider);
  if (query.model) params.set('model', query.model);
  if (query.includeQuotas === false) params.set('includeQuotas', '0');
  appendTimeZoneParams(params, query);
  const qs = params.toString();
  return qs ? `/usage/overview?${qs}` : '/usage/overview';
}

function buildHostsPath(query: UsageHostsQuery = {}): string {
  const params = new URLSearchParams();
  if (query.range) params.set('range', query.range);
  appendTimeZoneParams(params, query);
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
  if (query.sortDir) params.set('sortDir', query.sortDir);
  if (typeof query.limit === 'number' && Number.isFinite(query.limit)) {
    params.set('limit', String(Math.max(1, Math.min(200, Math.floor(query.limit)))));
  }
  if (typeof query.offset === 'number' && Number.isFinite(query.offset)) {
    params.set('offset', String(Math.max(0, Math.floor(query.offset))));
  }
  appendTimeZoneParams(params, query);
  const qs = params.toString();
  return qs ? `/usage/sessions?${qs}` : '/usage/sessions';
}

/**
 * ADR 0028 §3: Cross-host usage ledger, quota remaining, incremental sync,
 * and pricing/budget settings API client.
 */
export const usageApi = {
  usageSpeed: (options?: { signal?: AbortSignal }) =>
    request<UsageSpeedSnapshot>(
      '/usage/speed',
      options?.signal ? { signal: options.signal } : undefined,
    ),
  usageOverview: (query: UsageOverviewQuery = {}, options?: { signal?: AbortSignal }) =>
    request<UsageOverviewResponse>(
      buildOverviewPath(query),
      options?.signal ? { signal: options.signal } : undefined,
    ),
  usageHosts: (query: UsageHostsQuery = {}, options?: { signal?: AbortSignal }) =>
    request<UsageHostsResponse>(
      buildHostsPath(query),
      options?.signal ? { signal: options.signal } : undefined,
    ),
  usageSessions: (query: UsageSessionsQuery = {}, options?: { signal?: AbortSignal }) =>
    request<UsageSessionsResponse>(
      buildSessionsPath(query),
      options?.signal ? { signal: options.signal } : undefined,
    ),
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
  refreshUsagePricing: (payload: UsagePricingRefreshRequest = {}) =>
    request<UsagePricingRefreshResponse>('/usage/pricing/refresh', jsonBody(payload)),
  relayQuotas: () => request<RelayQuotaListResponse>('/usage/relay-quotas'),
  updateRelayQuota: (payload: RelayQuotaUpdateRequest) =>
    request<RelayQuotaListResponse>('/usage/relay-quotas', jsonBody(payload)),
  deleteRelayQuota: (id: string) =>
    request<RelayQuotaListResponse>(
      `/usage/relay-quotas/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  refreshRelayQuota: (id: string) =>
    request<RelayQuotaListResponse>(
      `/usage/relay-quotas/${encodeURIComponent(id)}/refresh`,
      { method: 'POST' },
    ),
};
