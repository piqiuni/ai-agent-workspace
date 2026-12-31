import { getHost, listHosts, type HostRow } from "../db/hosts.js";
import { acpSessionFor } from "../providers/acp/sessionStore.js";
import {
  buildMonthlyBudgets,
  localDayString,
  parseOptionalFilterText,
  parseOptionalProvider,
  parseUsageRange,
  parseUsageSort,
  parseUsageSortDir,
  parseUsageTimeZone,
  projectQuotas,
  rangeStartMs,
  resolveAllProviderModes,
} from "./budgets.js";
import { collectAcpUsageForHost, findLocalSessionLiveDetail } from "./collectorLocal.js";
import {
  computeCacheHitRate,
  computeSessionCost,
  computeUncachedInputTokens,
  roundUsd,
  sanitizeUsageText,
  workspaceLabelFromPath,
} from "./pricing.js";
import { getRemotePricingCache } from "./remotePricing.js";
import {
  getLedgerSession,
  getUsageSettings,
  getUserSyncStats,
  listLedgerRowsForUser,
  listQuotaSnapshotsForUser,
  upsertUsageLedgerAndQuotas,
} from "./store.js";
import {
  buildEnrichedQuotas,
  enrichQuotasWithLocalSubscriptions,
  probeAgyCliSubscriptionQuota,
  readCachedSniffAsync,
  type AgyCliQuotaGroup,
  type EnrichQuotasParams,
} from "./subscriptionQuota.js";
import type {
  UsageBillingMode,
  UsageCostBreakdown,
  UsageCostSource,
  UsageDailyModelSlice,
  UsageDailyPoint,
  UsageHostRow,
  UsageHostsResponse,
  UsageLedgerRecord,
  UsageModelBreakdown,
  UsageOverviewHostBreakdown,
  UsageOverviewResponse,
  UsageProviderBreakdown,
  UsageProviderId,
  UsageRange,
  UsageSessionDetailResponse,
  UsageSessionRow,
  UsageSessionSort,
  UsageSessionsResponse,
  UsageSortDir,
  UsageTimeZone,
  UsageTokenTotals,
} from "./types.js";

export {
  parseOptionalFilterText,
  parseOptionalProvider,
  parseUsageRange,
  parseUsageSort,
  parseUsageSortDir,
  parseUsageTimeZone,
  rangeStartMs,
};

const STALE_SYNC_MS = 2 * 60_000;
const STALE_PRICING_MS = 24 * 60 * 60_000;
const MAX_SESSION_ACTIVE_SPAN_MS = 8 * 60 * 60_000;
const DEFAULT_TZ: UsageTimeZone = { offsetMinutes: 0, tzName: null };

function computeActiveMinutes(rows: UsageLedgerRecord[]): number {
  if (rows.length === 0) return 0;
  const intervals: Array<[number, number]> = [];
  let fallbackMinutes = 0;
  for (const row of rows) {
    if (row.startedAt !== null && row.lastActivityAt > row.startedAt) {
      const end = Math.min(row.lastActivityAt, row.startedAt + MAX_SESSION_ACTIVE_SPAN_MS);
      intervals.push([row.startedAt, Math.max(row.startedAt + 60_000, end)]);
    } else {
      fallbackMinutes += Math.max(1, row.turnCount * 0.5);
    }
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let mergedMs = 0;
  let curStart = -1;
  let curEnd = -1;
  for (const [s, e] of intervals) {
    if (curStart < 0) { curStart = s; curEnd = e; }
    else if (s <= curEnd) { if (e > curEnd) curEnd = e; }
    else { mergedMs += curEnd - curStart; curStart = s; curEnd = e; }
  }
  if (curStart >= 0) mergedMs += curEnd - curStart;
  return Math.max(1, mergedMs / 60_000 + fallbackMinutes);
}

function aggregateCacheHitRate(rows: UsageLedgerRecord[]): number | null {
  let cachedSum = 0;
  let basisSum = 0;
  for (const row of rows) {
    const uncached = computeUncachedInputTokens(row.provider, row.inputTokens, row.cachedInputTokens);
    cachedSum += row.cachedInputTokens;
    basisSum += uncached + row.cachedInputTokens + row.cacheWriteTokens;
  }
  if (basisSum <= 0) return null;
  return Math.min(1, Math.max(0, cachedSum / basisSum));
}

function projectRowToModel(row: UsageLedgerRecord, targetModel: string): UsageLedgerRecord {
  const slices = row.modelUsage;
  if (!slices || slices.length === 0) return row;
  const matching = slices.filter((s) => s.model === targetModel);
  if (matching.length === 0) return row;
  const sumAll = slices.reduce((sum, s) => sum + s.totalTokens, 0);
  const turnCount = matching.reduce((s, x) => s + x.turnCount, 0);
  const inputTokens = matching.reduce((s, x) => s + x.inputTokens, 0);
  const cachedInputTokens = matching.reduce((s, x) => s + x.cachedInputTokens, 0);
  const cacheWriteTokens = matching.reduce((s, x) => s + x.cacheWriteTokens, 0);
  const outputTokens = matching.reduce((s, x) => s + x.outputTokens, 0);
  const reasoningTokens = matching.reduce((s, x) => s + x.reasoningTokens, 0);
  const totalTokens = matching.reduce((s, x) => s + x.totalTokens, 0);
  if (row.costSource === "native") {
    const nativeCostUsd = sumAll > 0 ? roundUsd((row.nativeCostUsd ?? 0) * (totalTokens / sumAll)) : 0;
    return { ...row, model: targetModel, modelUsage: matching, turnCount, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens, nativeCostUsd, estimatedCostUsd: null, costSource: "native" };
  }
  const hasEst = matching.some((s) => s.costSource === "estimated");
  const estSum = roundUsd(matching.reduce((s, x) => s + (x.costSource === "estimated" ? (x.estimatedCostUsd ?? 0) : 0), 0));
  return { ...row, model: targetModel, modelUsage: matching, turnCount, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens, nativeCostUsd: null, estimatedCostUsd: hasEst ? estSum : null, costSource: hasEst ? "estimated" : "unpriced" };
}

function computeTotals(rows: UsageLedgerRecord[]): UsageTokenTotals {
  let turnCount = 0; let inputTokens = 0; let cachedInputTokens = 0; let cacheWriteTokens = 0;
  let outputTokens = 0; let reasoningTokens = 0; let totalTokens = 0;
  let nativeCostUsd = 0; let estimatedCostUsd = 0; let unpricedTokens = 0; let unpricedSessions = 0;

  for (const row of rows) {
    turnCount += row.turnCount; inputTokens += row.inputTokens; cachedInputTokens += row.cachedInputTokens;
    cacheWriteTokens += row.cacheWriteTokens; outputTokens += row.outputTokens;
    reasoningTokens += row.reasoningTokens; totalTokens += row.totalTokens;
    if (row.costSource === "native") {
      nativeCostUsd += row.nativeCostUsd ?? 0;
    } else if (row.modelUsage && row.modelUsage.length > 0) {
      let rowEst = 0; let rowHasPriced = false; let rowUnpriced = 0;
      for (const s of row.modelUsage) {
        if (s.costSource === "estimated") { rowEst += s.estimatedCostUsd ?? 0; rowHasPriced = true; }
        else rowUnpriced += s.totalTokens;
      }
      estimatedCostUsd += rowEst;
      unpricedTokens += Math.min(row.totalTokens, rowUnpriced);
      if (!rowHasPriced) unpricedSessions += 1;
    } else if (row.costSource === "estimated") {
      estimatedCostUsd += row.estimatedCostUsd ?? 0;
    } else {
      unpricedTokens += row.totalTokens; unpricedSessions += 1;
    }
  }

  const nativeRounded = roundUsd(nativeCostUsd);
  const estimatedRounded = roundUsd(estimatedCostUsd);
  const activeMinutes = computeActiveMinutes(rows);
  return {
    sessionsCount: rows.length,
    turnCount,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate: aggregateCacheHitRate(rows),
    nativeCostUsd: nativeRounded,
    estimatedCostUsd: estimatedRounded,
    totalKnownCostUsd: roundUsd(nativeRounded + estimatedRounded),
    unpricedTokens,
    unpricedSessions,
    avgRpm: activeMinutes > 0 ? Math.round((turnCount / activeMinutes) * 100) / 100 : 0,
    avgTpm: activeMinutes > 0 ? Math.round(totalTokens / activeMinutes) : 0,
  };
}

function buildDailySeries(rows: UsageLedgerRecord[], offsetMinutes = 0): UsageDailyPoint[] {
  const byDay = new Map<string, { point: UsageDailyPoint; models: Map<string, UsageDailyModelSlice> }>();
  for (const row of rows) {
    const day = localDayString(row.lastActivityAt, offsetMinutes);
    let entry = byDay.get(day);
    if (!entry) {
      entry = {
        point: {
          day, dayUtc: day, sessionsCount: 0, turnCount: 0,
          inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0,
          outputTokens: 0, reasoningTokens: 0, totalTokens: 0,
          nativeCostUsd: 0, estimatedCostUsd: 0, totalKnownCostUsd: 0, byModel: [],
        },
        models: new Map(),
      };
      byDay.set(day, entry);
    }
    const { point, models } = entry;
    point.sessionsCount += 1;
    point.turnCount += row.turnCount;
    point.inputTokens += row.inputTokens;
    point.cachedInputTokens += row.cachedInputTokens;
    point.cacheWriteTokens += row.cacheWriteTokens;
    point.outputTokens += row.outputTokens;
    point.reasoningTokens += row.reasoningTokens;
    point.totalTokens += row.totalTokens;
    const slices = row.modelUsage;
    if (slices && slices.length > 0) {
      const sumTok = slices.reduce((s, x) => s + x.totalTokens, 0);
      for (const s of slices) {
        const sNat = row.costSource === "native" && sumTok > 0 ? (row.nativeCostUsd ?? 0) * (s.totalTokens / sumTok) : 0;
        const sEst = row.costSource !== "native" && s.costSource === "estimated" ? (s.estimatedCostUsd ?? 0) : 0;
        point.nativeCostUsd += sNat; point.estimatedCostUsd += sEst;
        const modelName = normalizeAggregatedModel(s.model);
        const mKey = `${row.provider}\0${modelName}`;
        const bucket = models.get(mKey) ?? { model: modelName, provider: row.provider, tokens: 0, costUsd: 0 };
        bucket.tokens += s.totalTokens; bucket.costUsd += row.costSource === "native" ? sNat : sEst; models.set(mKey, bucket);
      }
    } else {
      const rowCost = row.costSource === "native" ? (row.nativeCostUsd ?? 0) : row.costSource === "estimated" ? (row.estimatedCostUsd ?? 0) : 0;
      if (row.costSource === "native") point.nativeCostUsd += row.nativeCostUsd ?? 0;
      if (row.costSource === "estimated") point.estimatedCostUsd += row.estimatedCostUsd ?? 0;
      const modelName = normalizeAggregatedModel(row.model);
      const mKey = `${row.provider}\0${modelName}`;
      const slice = models.get(mKey) ?? { model: modelName, provider: row.provider, tokens: 0, costUsd: 0 };
      slice.tokens += row.totalTokens; slice.costUsd += rowCost; models.set(mKey, slice);
    }
  }

  return [...byDay.values()]
    .sort((a, b) => a.point.day.localeCompare(b.point.day))
    .map(({ point, models }) => {
      const nativeCostUsd = roundUsd(point.nativeCostUsd);
      const estimatedCostUsd = roundUsd(point.estimatedCostUsd);
      const byModel = [...models.values()]
        .map((m) => ({ ...m, costUsd: roundUsd(m.costUsd) }))
        .sort((a, b) => (b.costUsd !== a.costUsd ? b.costUsd - a.costUsd : b.tokens - a.tokens));
      return {
        ...point,
        nativeCostUsd,
        estimatedCostUsd,
        totalKnownCostUsd: roundUsd(nativeCostUsd + estimatedCostUsd),
        byModel,
      };
    });
}

const SYNTHETIC_MODEL_RE = /^\s*<[^>]+>\s*$/;

function normalizeAggregatedModel(raw: string | null | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || SYNTHETIC_MODEL_RE.test(trimmed)) return "unknown";
  return trimmed;
}

function buildModelBreakdown(rows: UsageLedgerRecord[]): UsageModelBreakdown[] {
  type ModelAcc = { provider: UsageProviderId; model: string; sessions: Set<string>; totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; outputTokens: number; reasoningTokens: number; uncachedBasis: number; cachedBasis: number; nativeCostUsd: number; estimatedCostUsd: number; hasNative: boolean; hasEstimated: boolean; };
  const groups = new Map<string, ModelAcc>();
  const add = (row: UsageLedgerRecord, model: string, inT: number, crT: number, cwT: number, outT: number, reT: number, totT: number, cs: UsageCostSource, natUsd: number, estUsd: number) => {
    const key = `${row.provider}\0${model}`;
    let acc = groups.get(key);
    if (!acc) { acc = { provider: row.provider, model, sessions: new Set(), totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, uncachedBasis: 0, cachedBasis: 0, nativeCostUsd: 0, estimatedCostUsd: 0, hasNative: false, hasEstimated: false }; groups.set(key, acc); }
    acc.sessions.add(`${row.hostId}\0${row.provider}\0${row.sessionId}`);
    acc.totalTokens += totT; acc.inputTokens += inT; acc.cachedInputTokens += crT; acc.cacheWriteTokens += cwT;
    acc.outputTokens += outT; acc.reasoningTokens += reT;
    acc.cachedBasis += crT; acc.uncachedBasis += computeUncachedInputTokens(row.provider, inT, crT) + crT + cwT;
    if (cs === "native") { acc.hasNative = true; acc.nativeCostUsd += natUsd; }
    else if (cs === "estimated") { acc.hasEstimated = true; acc.estimatedCostUsd += estUsd; }
  };
  for (const row of rows) {
    const slices = row.modelUsage;
    if (slices && slices.length > 0) {
      const sumTok = slices.reduce((s, x) => s + x.totalTokens, 0);
      for (const s of slices) {
        const sNat = row.costSource === "native" && sumTok > 0 ? (row.nativeCostUsd ?? 0) * (s.totalTokens / sumTok) : 0;
        const sCs: UsageCostSource = row.costSource === "native" ? "native" : (s.costSource ?? "unpriced");
        add(row, normalizeAggregatedModel(s.model), s.inputTokens, s.cachedInputTokens, s.cacheWriteTokens, s.outputTokens, s.reasoningTokens, s.totalTokens, sCs, sNat, sCs === "estimated" ? (s.estimatedCostUsd ?? 0) : 0);
      }
    } else {
      add(row, normalizeAggregatedModel(row.model), row.inputTokens, row.cachedInputTokens, row.cacheWriteTokens, row.outputTokens, row.reasoningTokens, row.totalTokens, row.costSource, row.nativeCostUsd ?? 0, row.estimatedCostUsd ?? 0);
    }
  }
  const out: UsageModelBreakdown[] = [];
  for (const acc of groups.values()) {
    const nativeCostUsd = roundUsd(acc.nativeCostUsd), estimatedCostUsd = roundUsd(acc.estimatedCostUsd);
    const totalKnownCostUsd = roundUsd(nativeCostUsd + estimatedCostUsd);
    if (acc.model === "unknown" && acc.totalTokens <= 0 && totalKnownCostUsd <= 0) continue;
    out.push({
      model: acc.model, provider: acc.provider, sessionsCount: acc.sessions.size,
      totalTokens: acc.totalTokens, inputTokens: acc.inputTokens, cachedInputTokens: acc.cachedInputTokens,
      cacheWriteTokens: acc.cacheWriteTokens, outputTokens: acc.outputTokens, reasoningTokens: acc.reasoningTokens,
      cacheHitRate: acc.uncachedBasis > 0 ? Math.min(1, Math.max(0, acc.cachedBasis / acc.uncachedBasis)) : null,
      nativeCostUsd, estimatedCostUsd, totalKnownCostUsd,
      costSource: acc.hasNative ? "native" : acc.hasEstimated ? "estimated" : "unpriced",
    });
  }
  return out.sort((a, b) => b.totalKnownCostUsd !== a.totalKnownCostUsd ? b.totalKnownCostUsd - a.totalKnownCostUsd : b.totalTokens - a.totalTokens);
}

function projectSessionRow(
  row: UsageLedgerRecord,
  billingModes: Map<UsageProviderId, UsageBillingMode>,
  hostsById: Map<string, HostRow>,
): UsageSessionRow {
  const hostName = sanitizeUsageText(
    hostsById.get(row.hostId)?.config.name ?? row.hostName ?? row.hostId,
    80,
  );
  const nativeCostUsd = row.costSource === "native" ? row.nativeCostUsd : null;
  const estimatedCostUsd = row.costSource === "estimated" ? row.estimatedCostUsd : null;
  return {
    hostId: row.hostId,
    hostName,
    provider: row.provider,
    sessionId: row.sessionId,
    title: sanitizeUsageText(row.title, 160) || row.sessionId,
    workspaceLabel: workspaceLabelFromPath(row.workspacePath),
    model: row.model,
    models: row.models.length > 0 ? row.models : row.model ? [row.model] : [],
    ...(row.modelUsage && row.modelUsage.length > 0 ? { modelUsage: row.modelUsage } : {}),
    turnCount: row.turnCount,
    inputTokens: row.inputTokens,
    cachedInputTokens: row.cachedInputTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    outputTokens: row.outputTokens,
    reasoningTokens: row.reasoningTokens,
    totalTokens: row.totalTokens,
    cacheHitRate: computeCacheHitRate(
      row.provider,
      row.inputTokens,
      row.cachedInputTokens,
      row.cacheWriteTokens,
    ),
    nativeCostUsd,
    estimatedCostUsd,
    displayCostUsd: nativeCostUsd ?? estimatedCostUsd ?? null,
    costSource: row.costSource,
    billingMode: billingModes.get(row.provider) ?? "api",
    startedAt: row.startedAt,
    lastActivityAt: row.lastActivityAt,
    durationMs:
      row.startedAt !== null ? Math.max(0, row.lastActivityAt - row.startedAt) : null,
    syncedAt: row.syncedAt,
  };
}

interface UsageOverviewQuery {
  range: UsageRange;
  hostId?: string | null;
  provider?: UsageProviderId | null;
  model?: string | null;
  timezone?: UsageTimeZone;
  includeQuotas?: boolean;
}

interface PreparedUsageOverview {
  base: Omit<UsageOverviewResponse, "quotas" | "subscriptionWindows">;
  enrichment: Omit<EnrichQuotasParams, "agyCliGroups">;
}

function prepareUsageOverview(
  userId: string,
  query: UsageOverviewQuery,
  now: number,
): PreparedUsageOverview {
  const timezone = query.timezone ?? DEFAULT_TZ;
  const sinceMs = rangeStartMs(query.range, now, timezone.offsetMinutes);
  const rawRows = listLedgerRowsForUser(userId, {
    sinceMs,
    hostId: query.hostId,
    provider: query.provider,
    model: query.model,
  });
  const rows =
    query.model && query.model !== "unknown"
      ? rawRows.map((row) => projectRowToModel(row, query.model!))
      : rawRows;
  const includeQuotas = query.includeQuotas !== false;
  const allQuotas = includeQuotas ? listQuotaSnapshotsForUser(userId) : [];
  const filteredQuotas = includeQuotas
    ? listQuotaSnapshotsForUser(userId, {
        hostId: query.hostId,
        provider: query.provider,
      })
    : [];
  const { settings } = getUsageSettings(userId);
  const { meta: remotePricingMeta } = getRemotePricingCache(userId, settings.remotePricingUrl);
  const billingModes = resolveAllProviderModes(settings, allQuotas);
  const hosts = listHosts(userId);
  const hostsById = new Map(hosts.map((h) => [h.id, h]));

  const totals = computeTotals(rows);
  const daily = buildDailySeries(rows, timezone.offsetMinutes);
  const byModel = buildModelBreakdown(rows);

  const byProviderMap = new Map<UsageProviderId, UsageLedgerRecord[]>();
  for (const row of rows) {
    const list = byProviderMap.get(row.provider) ?? [];
    list.push(row);
    byProviderMap.set(row.provider, list);
  }
  const byProvider: UsageProviderBreakdown[] = [...byProviderMap.entries()]
    .map(([provider, list]) => {
      const t = computeTotals(list);
      return {
        provider,
        billingMode: billingModes.get(provider) ?? "api",
        sessionsCount: t.sessionsCount,
        totalTokens: t.totalTokens,
        cacheHitRate: t.cacheHitRate,
        nativeCostUsd: t.nativeCostUsd,
        estimatedCostUsd: t.estimatedCostUsd,
        totalKnownCostUsd: t.totalKnownCostUsd,
        unpricedTokens: t.unpricedTokens,
        unpricedSessions: t.unpricedSessions,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);

  let nativeUsd = 0;
  let estimatedApiUsd = 0;
  let estimatedSubscriptionUsd = 0;
  for (const item of byProvider) {
    nativeUsd += item.nativeCostUsd;
    if (item.billingMode === "subscription") {
      estimatedSubscriptionUsd += item.estimatedCostUsd;
    } else {
      estimatedApiUsd += item.estimatedCostUsd;
    }
  }
  const byCost: UsageCostBreakdown = {
    nativeUsd: roundUsd(nativeUsd),
    estimatedApiUsd: roundUsd(estimatedApiUsd),
    estimatedSubscriptionUsd: roundUsd(estimatedSubscriptionUsd),
    totalKnownUsd: roundUsd(nativeUsd + estimatedApiUsd + estimatedSubscriptionUsd),
    unpricedTokens: totals.unpricedTokens,
    unpricedSessions: totals.unpricedSessions,
  };

  const syncStats = getUserSyncStats(userId);
  const byHostMap = new Map<string, UsageLedgerRecord[]>();
  for (const row of rows) {
    const list = byHostMap.get(row.hostId) ?? [];
    list.push(row);
    byHostMap.set(row.hostId, list);
  }
  const byHost: UsageOverviewHostBreakdown[] = [...byHostMap.entries()]
    .map(([hostId, list]) => {
      const t = computeTotals(list);
      const hostName = sanitizeUsageText(hostsById.get(hostId)?.config.name ?? list[0]?.hostName ?? hostId, 80);
      return { hostId, hostName, sessionsCount: t.sessionsCount, totalTokens: t.totalTokens, totalKnownCostUsd: t.totalKnownCostUsd };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens);
  const pricingFetchedAt = remotePricingMeta.fetchedAt ?? null;
  const localHost =
    (query.hostId ? hostsById.get(query.hostId) : null) ??
    hosts.find((h) => h.config.kind === "local" && h.config.enabled !== false) ??
    null;
  const sevenDaysAgo = now - 7 * 24 * 60 * 60_000;
  const windowRows = !includeQuotas
    ? []
    : sinceMs === null || sinceMs <= sevenDaysAgo
      ? rows
      : listLedgerRowsForUser(userId, {
          sinceMs: sevenDaysAgo,
          hostId: query.hostId,
          provider: query.provider,
        });
  return {
    base: {
      range: query.range,
      generatedAt: now,
      timezone,
      totals,
      daily,
      byModel,
      byProvider,
      byHost,
      byCost,
      budgets: buildMonthlyBudgets(userId, settings, billingModes, now, timezone.offsetMinutes),
      syncMeta: {
        lastSyncedAt: syncStats.lastSyncedAt,
        hostsSynced: syncStats.syncedHostIds.size,
        hostsTotal: Math.max(hosts.length, syncStats.syncedHostIds.size),
        stale: syncStats.lastSyncedAt === null || now - syncStats.lastSyncedAt > STALE_SYNC_MS,
        pricingFetchedAt,
        pricingStale: pricingFetchedAt === null || now - pricingFetchedAt > STALE_PRICING_MS,
      },
    },
    enrichment: {
      localHost: localHost?.config.kind === "local" ? localHost : null,
      existingQuotas: projectQuotas(filteredQuotas, hostsById),
      ledgerRows: windowRows,
      providerFilter: query.provider,
      now,
    },
  };
}

function assembleUsageOverview(
  base: Omit<UsageOverviewResponse, "quotas" | "subscriptionWindows">,
  enriched: {
    quotas: UsageOverviewResponse["quotas"];
    subscriptionWindows: UsageOverviewResponse["subscriptionWindows"];
  },
): UsageOverviewResponse {
  return {
    ...base,
    quotas: enriched.quotas,
    subscriptionWindows: enriched.subscriptionWindows,
  };
}

export function buildUsageOverview(
  userId: string,
  query: UsageOverviewQuery,
  now = Date.now(),
  agyCliGroups?: readonly AgyCliQuotaGroup[],
): UsageOverviewResponse {
  const prepared = prepareUsageOverview(userId, query, now);
  const enriched = enrichQuotasWithLocalSubscriptions({
    ...prepared.enrichment,
    agyCliGroups,
  });
  return assembleUsageOverview(prepared.base, enriched);
}

export async function buildUsageOverviewAsync(
  userId: string,
  query: UsageOverviewQuery,
  now = Date.now(),
): Promise<UsageOverviewResponse> {
  const prepared = prepareUsageOverview(userId, query, now);
  if (query.includeQuotas === false) {
    return assembleUsageOverview(prepared.base, { quotas: [], subscriptionWindows: [] });
  }
  const localHost = prepared.enrichment.localHost;
  const shouldProbeAgy =
    (!query.provider || query.provider === "agy") &&
    localHost &&
    localHost.config.enabled !== false;
  const [agyCliGroups, sniffed] = await Promise.all([
    shouldProbeAgy
      ? probeAgyCliSubscriptionQuota({ hostConfig: localHost.config, now, staleWhileRevalidate: true, waitMs: 1200 })
      : Promise.resolve(undefined),
    localHost
      ? readCachedSniffAsync(localHost, now, { allowStale: true, waitMs: 800 })
      : Promise.resolve(null),
  ]);
  const enriched = buildEnrichedQuotas({ ...prepared.enrichment, agyCliGroups }, sniffed);
  return assembleUsageOverview(prepared.base, enriched);
}

export function buildUsageHosts(
  userId: string,
  range: UsageRange,
  now = Date.now(),
  timezone: UsageTimeZone = DEFAULT_TZ,
): UsageHostsResponse {
  const sinceMs = rangeStartMs(range, now, timezone.offsetMinutes);
  const rows = listLedgerRowsForUser(userId, { sinceMs });
  const configuredHosts = listHosts(userId);
  const hostsById = new Map(configuredHosts.map((h) => [h.id, h]));

  const rowsByHost = new Map<string, UsageLedgerRecord[]>();
  for (const row of rows) {
    const list = rowsByHost.get(row.hostId) ?? [];
    list.push(row);
    rowsByHost.set(row.hostId, list);
  }

  const allHostIds = new Set<string>([
    ...configuredHosts.map((h) => h.id),
    ...rowsByHost.keys(),
  ]);

  const hostRows: UsageHostRow[] = [];
  for (const hostId of allHostIds) {
    const configured = hostsById.get(hostId);
    const list = rowsByHost.get(hostId) ?? [];
    const totals = computeTotals(list);
    const providers = [...new Set(list.map((r) => r.provider))].sort();
    const kind = configured?.config.kind;
    const hostKind: UsageHostRow["hostKind"] =
      kind === "local" || kind === "ssh" || kind === "agent" ? kind : "unknown";
    const lastActivityAt =
      list.length > 0 ? Math.max(...list.map((r) => r.lastActivityAt)) : null;
    const lastSyncedAt =
      list.length > 0 ? Math.max(...list.map((r) => r.syncedAt)) : null;

    hostRows.push({
      hostId,
      hostName: sanitizeUsageText(
        configured?.config.name ?? list[0]?.hostName ?? hostId,
        80,
      ),
      hostKind,
      enabled: configured ? configured.config.enabled !== false : false,
      providers,
      sessionsCount: totals.sessionsCount,
      turnCount: totals.turnCount,
      inputTokens: totals.inputTokens,
      cachedInputTokens: totals.cachedInputTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      outputTokens: totals.outputTokens,
      reasoningTokens: totals.reasoningTokens,
      totalTokens: totals.totalTokens,
      cacheHitRate: totals.cacheHitRate,
      nativeCostUsd: totals.nativeCostUsd,
      estimatedCostUsd: totals.estimatedCostUsd,
      totalKnownCostUsd: totals.totalKnownCostUsd,
      unpricedSessions: totals.unpricedSessions,
      lastActivityAt,
      lastSyncedAt,
    });
  }

  hostRows.sort((a, b) =>
    b.totalTokens !== a.totalTokens
      ? b.totalTokens - a.totalTokens
      : a.hostName.localeCompare(b.hostName),
  );
  return { range, hosts: hostRows };
}

function compareNullableNumber(a: number | null, b: number | null, dir: 1 | -1): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * dir;
}

function compareNullableText(a: string | null, b: string | null, dir: 1 | -1): number {
  const aVal = a?.trim() || null;
  const bVal = b?.trim() || null;
  if (aVal === null && bVal === null) return 0;
  if (aVal === null) return 1;
  if (bVal === null) return -1;
  return aVal.localeCompare(bVal, undefined, { sensitivity: "base" }) * dir;
}

export function buildUsageSessions(
  userId: string,
  query: {
    range: UsageRange;
    hostId?: string | null;
    provider?: UsageProviderId | null;
    model?: string | null;
    q?: string | null;
    sort: UsageSessionSort;
    sortDir?: UsageSortDir;
    limit: number;
    offset: number;
    timezone?: UsageTimeZone;
  },
  now = Date.now(),
): UsageSessionsResponse {
  const sinceMs = rangeStartMs(query.range, now, query.timezone?.offsetMinutes ?? 0);
  const rows = listLedgerRowsForUser(userId, {
    sinceMs,
    hostId: query.hostId,
    provider: query.provider,
    model: query.model,
  });
  const quotas = listQuotaSnapshotsForUser(userId);
  const { settings } = getUsageSettings(userId);
  const billingModes = resolveAllProviderModes(settings, quotas);
  const hostsById = new Map(listHosts(userId).map((h) => [h.id, h]));

  let projected = rows.map((row) => projectSessionRow(row, billingModes, hostsById));

  if (query.q) {
    const needle = query.q.toLowerCase();
    projected = projected.filter(
      (item) =>
        item.title.toLowerCase().includes(needle) ||
        item.sessionId.toLowerCase().includes(needle) ||
        (item.model?.toLowerCase().includes(needle) ?? false) ||
        (item.workspaceLabel?.toLowerCase().includes(needle) ?? false) ||
        item.hostName.toLowerCase().includes(needle),
    );
  }

  const dir: 1 | -1 = query.sortDir === "asc" ? 1 : -1;
  projected.sort((a, b) => {
    let diff = 0;
    switch (query.sort) {
      case "title":
        diff = a.title.localeCompare(b.title, undefined, { sensitivity: "base" }) * dir;
        break;
      case "host": {
        const hostDiff = a.hostName.localeCompare(b.hostName, undefined, { sensitivity: "base" });
        diff = (hostDiff !== 0 ? hostDiff : a.provider.localeCompare(b.provider)) * dir;
        break;
      }
      case "model":
        diff = compareNullableText(a.model, b.model, dir);
        break;
      case "turns":
        diff = (a.turnCount - b.turnCount) * dir;
        break;
      case "duration":
        diff = compareNullableNumber(a.durationMs, b.durationMs, dir);
        break;
      case "tokens":
        diff = (a.totalTokens - b.totalTokens) * dir;
        break;
      case "cacheHit":
        diff = compareNullableNumber(a.cacheHitRate, b.cacheHitRate, dir);
        break;
      case "cost":
        diff = compareNullableNumber(a.displayCostUsd, b.displayCostUsd, dir);
        break;
      case "recent":
        diff = (a.lastActivityAt - b.lastActivityAt) * dir;
        break;
    }
    if (diff !== 0) return diff;
    if (b.lastActivityAt !== a.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
    return a.sessionId.localeCompare(b.sessionId);
  });

  const total = projected.length;
  const sessions = projected.slice(query.offset, query.offset + query.limit);
  return { range: query.range, total, sessions };
}

export function buildUsageSessionDetail(
  userId: string,
  hostId: string,
  sessionId: string,
  now = Date.now(),
): UsageSessionDetailResponse | null {
  const host = getHost(userId, hostId);
  let contextWindow: { used: number | null; peakUsed: number | null; size: number | null } | null =
    null;

  if (host && host.config.enabled !== false) {
    const acp = acpSessionFor(userId, hostId, sessionId);
    if (acp?.usage) {
      const upserts = collectAcpUsageForHost(userId, host, [acp]);
      if (upserts.length > 0) upsertUsageLedgerAndQuotas(userId, upserts, [], now);
      contextWindow = { used: acp.usage.used, peakUsed: acp.usage.used, size: acp.usage.size };
    } else if (host.config.kind === "local") {
      const providerHint: "claude-code" | "agy" | "codex" = sessionId.startsWith("claude:")
        ? "claude-code"
        : sessionId.startsWith("agy:")
          ? "agy"
          : "codex";
      const live = findLocalSessionLiveDetail(host, providerHint, sessionId);
      if (live) {
        upsertUsageLedgerAndQuotas(userId, [live.upsert], live.quota ? [live.quota] : [], now);
        contextWindow = live.contextWindow;
      }
    }
  }

  const record = getLedgerSession(userId, hostId, sessionId);
  if (!record) return null;

  const { settings } = getUsageSettings(userId);
  const { prices: remotePrices } = getRemotePricingCache(userId, settings.remotePricingUrl);
  const quotas = listQuotaSnapshotsForUser(userId);
  const billingModes = resolveAllProviderModes(settings, quotas);
  const hostsById = new Map(listHosts(userId).map((h) => [h.id, h]));
  const session = projectSessionRow(record, billingModes, hostsById);
  const costResult = computeSessionCost({
    provider: record.provider,
    model: record.model,
    inputTokens: record.inputTokens,
    cachedInputTokens: record.cachedInputTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    outputTokens: record.outputTokens,
    nativeCostUsd: record.costSource === "native" ? record.nativeCostUsd : null,
    pricingOverrides: settings.pricingOverrides,
    modelAliases: settings.modelAliases,
    remotePrices,
  });

  return {
    session,
    contextWindow,
    pricingApplied: costResult.pricingApplied,
    sampledAt: record.syncedAt || now,
  };
}
