import type {
  UsageCostBreakdown,
  UsageHostsResponse,
  UsageOverviewResponse,
  UsageSessionsResponse,
  UsageSpeedBucket,
  UsageSpeedSnapshot,
  UsageSyncMeta,
  UsageTokenTotals,
} from '../../lib/api';

/**
 * Null-safe normalisation of every usage payload the Usage page consumes.
 * A partial / legacy / error-shaped payload must never crash a `.length` read.
 */

const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

const EMPTY_TOTALS: UsageTokenTotals = {
  sessionsCount: 0, turnCount: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
  outputTokens: 0, reasoningTokens: 0, totalTokens: 0, cacheHitRate: null, nativeCostUsd: 0,
  estimatedCostUsd: 0, totalKnownCostUsd: 0, unpricedTokens: 0, unpricedSessions: 0,
};
const EMPTY_COST: UsageCostBreakdown = {
  nativeUsd: 0, estimatedApiUsd: 0, estimatedSubscriptionUsd: 0, totalKnownUsd: 0, unpricedTokens: 0, unpricedSessions: 0,
};
const EMPTY_SYNC: UsageSyncMeta = { lastSyncedAt: null, hostsSynced: 0, hostsTotal: 0, stale: false };

export function normalizeUsageOverview(raw: UsageOverviewResponse | null | undefined): UsageOverviewResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as unknown as Record<string, unknown>;
  return {
    ...(raw as UsageOverviewResponse),
    totals: { ...EMPTY_TOTALS, ...rec(r.totals) } as UsageTokenTotals,
    daily: arr(r.daily),
    byModel: arr(r.byModel),
    byProvider: arr(r.byProvider),
    byCost: { ...EMPTY_COST, ...rec(r.byCost) } as UsageCostBreakdown,
    quotas: arr(r.quotas),
    subscriptionWindows: arr(r.subscriptionWindows),
    budgets: arr(r.budgets),
    syncMeta: { ...EMPTY_SYNC, ...rec(r.syncMeta) } as UsageSyncMeta,
  };
}

export function normalizeUsageHosts(raw: UsageHostsResponse | null | undefined): UsageHostsResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  return { ...raw, hosts: arr((raw as unknown as Record<string, unknown>).hosts).map((h) => ({
    ...(h as object),
    providers: arr((rec(h) as { providers?: unknown }).providers),
  })) as UsageHostsResponse['hosts'] };
}

export function normalizeUsageSessions(raw: UsageSessionsResponse | null | undefined): UsageSessionsResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const sessions = arr<Record<string, unknown>>((raw as unknown as Record<string, unknown>).sessions).map((s) => ({
    ...s,
    models: arr(s.models),
  }));
  return { ...raw, total: num((raw as unknown as Record<string, unknown>).total, sessions.length), sessions } as unknown as UsageSessionsResponse;
}

export function normalizeSpeedSnapshot(raw: UsageSpeedSnapshot | null | undefined): UsageSpeedSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as unknown as Record<string, unknown>;
  const byHost = arr<Record<string, unknown>>(r.byHost).map((h) => ({
    ...h,
    activeConcurrency: num(h.activeConcurrency),
    currentTps: num(h.currentTps),
    providers: arr(h.providers),
  }));
  const activeSessions = arr<Record<string, unknown>>(r.activeSessions);
  const currentTps = num(r.currentTps);
  let activeConcurrency = num(r.activeConcurrency);
  // Never claim 0 concurrency while throughput is positive.
  const streaming = activeSessions.filter((s) => num(s.currentTps) > 0).length;
  if (activeConcurrency === 0 && (currentTps > 0 || streaming > 0)) {
    activeConcurrency = Math.max(1, streaming);
  }
  return {
    ...(raw as UsageSpeedSnapshot),
    activeConcurrency,
    currentTps,
    sparkline: arr<UsageSpeedBucket>(r.sparkline),
    byHost: byHost as unknown as UsageSpeedSnapshot['byHost'],
    activeSessions: activeSessions as unknown as UsageSpeedSnapshot['activeSessions'],
  };
}

export type UsageErrorKind = 'network' | 'auth' | 'server' | 'unknown';

/** Classify an error into a localisable kind without ever surfacing the raw message as a headline. */
export function classifyUsageError(cause: unknown): UsageErrorKind {
  const status = (cause as { status?: number } | null)?.status;
  if (status === 401 || status === 403) return 'auth';
  if (typeof status === 'number' && status >= 500) return 'server';
  const msg = cause instanceof Error ? cause.message : '';
  if (/failed to fetch|network|load failed|ECONN/i.test(msg)) return 'network';
  return 'unknown';
}
