import { isUnsafeMobileUsageText } from './usageTextSafety';
import {
  MOBILE_USAGE_PROVIDERS,
  MOBILE_USAGE_RANGES,
  MOBILE_USAGE_TRUNCATED_ARRAYS,
  type MobileUsageBudget,
  type MobileUsageBudgetScope,
  type MobileUsageBudgetStatus,
  type MobileUsageCostBreakdown,
  type MobileUsageCostSource,
  type MobileUsageModelBreakdown,
  type MobileUsageOverview,
  type MobileUsageProviderBreakdown,
  type MobileUsageProviderId,
  type MobileUsageQuota,
  type MobileUsageQuotaProviderId,
  type MobileUsageQuotaWindow,
  type MobileUsageRange,
  type MobileUsageSyncMeta,
  type MobileUsageTokenTotals,
  type MobileUsageTruncatedArray,
} from './types';

const COST_SOURCES: readonly MobileUsageCostSource[] = ['native', 'estimated', 'unpriced', 'mixed'];
const BUDGET_STATUSES: readonly MobileUsageBudgetStatus[] = [
  'ok',
  'warn',
  'exceeded',
  'unconfigured',
];
const QUOTA_PROVIDERS: readonly MobileUsageQuotaProviderId[] = ['codex', 'claude-code', 'agy'];
const BUDGET_SCOPES: readonly MobileUsageBudgetScope[] = ['global', ...MOBILE_USAGE_PROVIDERS];
const BILLING_MODES = ['api', 'subscription'] as const;

export { isUnsafeMobileUsageText } from './usageTextSafety';

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MONTH_UTC = /^\d{4}-(?:0[1-9]|1[0-2])$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function safeText(value: unknown, max = 160): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > max ||
    isUnsafeMobileUsageText(value) ||
    isUnsafeMobileUsageText(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function optionalText(value: unknown, max = 160): string | null | undefined {
  if (value === null) return null;
  const parsed = safeText(value, max);
  return parsed === null ? undefined : parsed;
}

function safeId(value: unknown, max = 128): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  if (
    !SAFE_ID.test(value) ||
    value.includes('..') ||
    isUnsafeMobileUsageText(value)
  ) {
    return null;
  }
  return value;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0
    ? value
    : null;
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function positiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function nullableNonNegativeNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return nonNegativeNumber(value) ?? undefined;
}

function nullablePositiveNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return positiveNumber(value) ?? undefined;
}

function nullableNonNegativeInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  return nonNegativeInt(value) ?? undefined;
}

function nullablePositiveInt(value: unknown): number | null | undefined {
  if (value === null) return null;
  return positiveInt(value) ?? undefined;
}

function closeEnough(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-6 * Math.max(1, Math.abs(left), Math.abs(right));
}

function budgetUsdClose(left: number, right: number): boolean { return Math.abs(left - right) <= 1e-5; }
function budgetPercentClose(left: number, right: number): boolean { return Math.abs(left - right) <= 0.011; }

function parseCacheHitRate(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    return undefined;
  }
  return value;
}

function parseTotals(value: unknown): MobileUsageTokenTotals | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'sessionsCount',
      'turnCount',
      'inputTokens',
      'cachedInputTokens',
      'cacheWriteTokens',
      'outputTokens',
      'reasoningTokens',
      'totalTokens',
      'cacheHitRate',
      'nativeCostUsd',
      'estimatedCostUsd',
      'totalKnownCostUsd',
      'unpricedTokens',
      'unpricedSessions',
    ])
  ) {
    return null;
  }
  const sessionsCount = nonNegativeInt(value.sessionsCount);
  const turnCount = nonNegativeInt(value.turnCount);
  const inputTokens = nonNegativeInt(value.inputTokens);
  const cachedInputTokens = nonNegativeInt(value.cachedInputTokens);
  const cacheWriteTokens = nonNegativeInt(value.cacheWriteTokens);
  const outputTokens = nonNegativeInt(value.outputTokens);
  const reasoningTokens = nonNegativeInt(value.reasoningTokens);
  const totalTokens = nonNegativeInt(value.totalTokens);
  const cacheHitRate = parseCacheHitRate(value.cacheHitRate);
  const nativeCostUsd = nonNegativeNumber(value.nativeCostUsd);
  const estimatedCostUsd = nonNegativeNumber(value.estimatedCostUsd);
  const totalKnownCostUsd = nonNegativeNumber(value.totalKnownCostUsd);
  const unpricedTokens = nonNegativeInt(value.unpricedTokens);
  const unpricedSessions = nonNegativeInt(value.unpricedSessions);
  if (
    sessionsCount === null ||
    turnCount === null ||
    inputTokens === null ||
    cachedInputTokens === null ||
    cacheWriteTokens === null ||
    outputTokens === null ||
    reasoningTokens === null ||
    totalTokens === null ||
    cacheHitRate === undefined ||
    nativeCostUsd === null ||
    estimatedCostUsd === null ||
    totalKnownCostUsd === null ||
    unpricedTokens === null ||
    unpricedSessions === null ||
    unpricedSessions > sessionsCount ||
    unpricedTokens > totalTokens ||
    !closeEnough(totalKnownCostUsd, nativeCostUsd + estimatedCostUsd)
  ) {
    return null;
  }
  return Object.freeze({
    sessionsCount,
    turnCount,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate,
    nativeCostUsd,
    estimatedCostUsd,
    totalKnownCostUsd,
    unpricedTokens,
    unpricedSessions,
  });
}

function parseCostBreakdown(value: unknown): MobileUsageCostBreakdown | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'nativeUsd',
      'estimatedApiUsd',
      'estimatedSubscriptionUsd',
      'totalKnownUsd',
      'unpricedTokens',
      'unpricedSessions',
    ])
  ) {
    return null;
  }
  const nativeUsd = nonNegativeNumber(value.nativeUsd);
  const estimatedApiUsd = nonNegativeNumber(value.estimatedApiUsd);
  const estimatedSubscriptionUsd = nonNegativeNumber(value.estimatedSubscriptionUsd);
  const totalKnownUsd = nonNegativeNumber(value.totalKnownUsd);
  const unpricedTokens = nonNegativeInt(value.unpricedTokens);
  const unpricedSessions = nonNegativeInt(value.unpricedSessions);
  if (
    nativeUsd === null ||
    estimatedApiUsd === null ||
    estimatedSubscriptionUsd === null ||
    totalKnownUsd === null ||
    unpricedTokens === null ||
    unpricedSessions === null ||
    !closeEnough(
      totalKnownUsd,
      nativeUsd + estimatedApiUsd + estimatedSubscriptionUsd,
    )
  ) {
    return null;
  }
  return Object.freeze({
    nativeUsd,
    estimatedApiUsd,
    estimatedSubscriptionUsd,
    totalKnownUsd,
    unpricedTokens,
    unpricedSessions,
  });
}

function parseModelBreakdown(value: unknown): MobileUsageModelBreakdown | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'model',
      'provider',
      'sessionsCount',
      'totalTokens',
      'inputTokens',
      'cachedInputTokens',
      'cacheWriteTokens',
      'outputTokens',
      'reasoningTokens',
      'cacheHitRate',
      'nativeCostUsd',
      'estimatedCostUsd',
      'totalKnownCostUsd',
      'costSource',
    ])
  ) {
    return null;
  }
  const model = safeText(value.model, 160);
  const provider = MOBILE_USAGE_PROVIDERS.includes(value.provider as MobileUsageProviderId)
    ? (value.provider as MobileUsageProviderId)
    : null;
  const sessionsCount = nonNegativeInt(value.sessionsCount);
  const totalTokens = nonNegativeInt(value.totalTokens);
  const inputTokens = nonNegativeInt(value.inputTokens);
  const cachedInputTokens = nonNegativeInt(value.cachedInputTokens);
  const cacheWriteTokens = nonNegativeInt(value.cacheWriteTokens);
  const outputTokens = nonNegativeInt(value.outputTokens);
  const reasoningTokens = nonNegativeInt(value.reasoningTokens);
  const cacheHitRate = parseCacheHitRate(value.cacheHitRate);
  const nativeCostUsd = nonNegativeNumber(value.nativeCostUsd);
  const estimatedCostUsd = nonNegativeNumber(value.estimatedCostUsd);
  const totalKnownCostUsd = nonNegativeNumber(value.totalKnownCostUsd);
  const costSource = COST_SOURCES.includes(value.costSource as MobileUsageCostSource)
    ? (value.costSource as MobileUsageCostSource)
    : null;
  if (
    model === null ||
    provider === null ||
    sessionsCount === null ||
    totalTokens === null ||
    inputTokens === null ||
    cachedInputTokens === null ||
    cacheWriteTokens === null ||
    outputTokens === null ||
    reasoningTokens === null ||
    cacheHitRate === undefined ||
    nativeCostUsd === null ||
    estimatedCostUsd === null ||
    totalKnownCostUsd === null ||
    costSource === null ||
    !closeEnough(totalKnownCostUsd, nativeCostUsd + estimatedCostUsd)
  ) {
    return null;
  }
  if (
    (costSource === 'native' && estimatedCostUsd !== 0) ||
    (costSource === 'estimated' && nativeCostUsd !== 0) ||
    (costSource === 'unpriced' && totalKnownCostUsd !== 0) ||
    (costSource === 'mixed' && (nativeCostUsd === 0 || estimatedCostUsd === 0))
  ) {
    return null;
  }
  return Object.freeze({
    model,
    provider,
    sessionsCount,
    totalTokens,
    inputTokens,
    cachedInputTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    cacheHitRate,
    nativeCostUsd,
    estimatedCostUsd,
    totalKnownCostUsd,
    costSource,
  });
}

function parseProviderBreakdown(value: unknown): MobileUsageProviderBreakdown | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'provider',
      'billingMode',
      'sessionsCount',
      'totalTokens',
      'cacheHitRate',
      'nativeCostUsd',
      'estimatedCostUsd',
      'totalKnownCostUsd',
      'unpricedTokens',
      'unpricedSessions',
    ])
  ) {
    return null;
  }
  const provider = MOBILE_USAGE_PROVIDERS.includes(value.provider as MobileUsageProviderId)
    ? (value.provider as MobileUsageProviderId)
    : null;
  const billingMode = BILLING_MODES.includes(value.billingMode as (typeof BILLING_MODES)[number])
    ? (value.billingMode as (typeof BILLING_MODES)[number])
    : null;
  const sessionsCount = nonNegativeInt(value.sessionsCount);
  const totalTokens = nonNegativeInt(value.totalTokens);
  const cacheHitRate = parseCacheHitRate(value.cacheHitRate);
  const nativeCostUsd = nonNegativeNumber(value.nativeCostUsd);
  const estimatedCostUsd = nonNegativeNumber(value.estimatedCostUsd);
  const totalKnownCostUsd = nonNegativeNumber(value.totalKnownCostUsd);
  const unpricedTokens = nonNegativeInt(value.unpricedTokens);
  const unpricedSessions = nonNegativeInt(value.unpricedSessions);
  if (
    provider === null ||
    billingMode === null ||
    sessionsCount === null ||
    totalTokens === null ||
    cacheHitRate === undefined ||
    nativeCostUsd === null ||
    estimatedCostUsd === null ||
    totalKnownCostUsd === null ||
    unpricedTokens === null ||
    unpricedSessions === null ||
    unpricedSessions > sessionsCount ||
    unpricedTokens > totalTokens ||
    !closeEnough(totalKnownCostUsd, nativeCostUsd + estimatedCostUsd)
  ) {
    return null;
  }
  return Object.freeze({
    provider,
    billingMode,
    sessionsCount,
    totalTokens,
    cacheHitRate,
    nativeCostUsd,
    estimatedCostUsd,
    totalKnownCostUsd,
    unpricedTokens,
    unpricedSessions,
  });
}

function parseQuotaWindow(value: unknown): MobileUsageQuotaWindow | null | undefined {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !exactKeys(value, ['usedPercent', 'remainingPercent', 'windowMinutes', 'resetsAt'])
  ) {
    return undefined;
  }
  const usedPercent = nullableNonNegativeNumber(value.usedPercent);
  const remainingPercent = nullableNonNegativeNumber(value.remainingPercent);
  const windowMinutes = nullablePositiveInt(value.windowMinutes);
  const resetsAt = nullableNonNegativeInt(value.resetsAt);
  if (
    usedPercent === undefined ||
    remainingPercent === undefined ||
    windowMinutes === undefined ||
    resetsAt === undefined
  ) {
    return undefined;
  }
  if (usedPercent !== null && usedPercent > 100) return undefined;
  if (remainingPercent !== null && remainingPercent > 100) return undefined;
  if ((usedPercent === null) !== (remainingPercent === null)) return undefined;
  if (
    usedPercent !== null &&
    remainingPercent !== null &&
    !closeEnough(usedPercent + remainingPercent, 100)
  ) {
    return undefined;
  }
  if (
    usedPercent === null &&
    remainingPercent === null &&
    windowMinutes === null &&
    resetsAt === null
  ) {
    return undefined;
  }
  return Object.freeze({ usedPercent, remainingPercent, windowMinutes, resetsAt });
}

function parseCredits(value: unknown): MobileUsageQuota['credits'] | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !exactKeys(value, ['hasCredits', 'unlimited', 'balance'])) {
    return undefined;
  }
  const booleanOrNull = (entry: unknown): boolean | null | undefined =>
    entry === null || typeof entry === 'boolean' ? entry : undefined;
  const hasCredits = booleanOrNull(value.hasCredits);
  const unlimited = booleanOrNull(value.unlimited);
  const balance = nullableNonNegativeNumber(value.balance);
  if (hasCredits === undefined || unlimited === undefined || balance === undefined) {
    return undefined;
  }
  return Object.freeze({ hasCredits, unlimited, balance });
}

function parseQuota(value: unknown): MobileUsageQuota | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'source',
      'hostId',
      'hostName',
      'provider',
      'limitId',
      'limitName',
      'planType',
      'primary',
      'secondary',
      'credits',
      'spendControlReached',
      'sampledAt',
    ]) ||
    value.source !== 'native-rate-limit'
  ) {
    return null;
  }
  const hostId = safeId(value.hostId);
  const hostName = safeText(value.hostName, 80);
  const provider = QUOTA_PROVIDERS.includes(value.provider as MobileUsageQuotaProviderId)
    ? (value.provider as MobileUsageQuotaProviderId)
    : null;
  const limitId = safeId(value.limitId);
  const limitName = optionalText(value.limitName, 80);
  const planType = optionalText(value.planType, 64);
  const primary = parseQuotaWindow(value.primary);
  const secondary = parseQuotaWindow(value.secondary);
  const credits = parseCredits(value.credits);
  const spendControlReached =
    value.spendControlReached === null || typeof value.spendControlReached === 'boolean'
      ? value.spendControlReached
      : undefined;
  const sampledAt = nonNegativeInt(value.sampledAt);
  if (
    hostId === null ||
    hostName === null ||
    provider === null ||
    limitId === null ||
    limitName === undefined ||
    planType === undefined ||
    primary === undefined ||
    secondary === undefined ||
    credits === undefined ||
    spendControlReached === undefined ||
    sampledAt === null ||
    (primary === null && secondary === null && credits === null && spendControlReached === null)
  ) {
    return null;
  }
  return Object.freeze({
    source: 'native-rate-limit',
    hostId,
    hostName,
    provider,
    limitId,
    limitName,
    planType,
    primary,
    secondary,
    credits,
    spendControlReached,
    sampledAt,
  });
}

function expectedBudgetStatus(
  usdPercent: number | null,
  tokenPercent: number | null,
  warnThresholdPercent: number,
): MobileUsageBudgetStatus {
  if (usdPercent === null && tokenPercent === null) return 'unconfigured';
  const worst = Math.max(usdPercent ?? 0, tokenPercent ?? 0);
  if (worst >= 100) return 'exceeded';
  if (worst >= warnThresholdPercent) return 'warn';
  return 'ok';
}

function parseBudget(value: unknown): MobileUsageBudget | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'source',
      'scope',
      'monthUtc',
      'billingMode',
      'monthlyUsdLimit',
      'monthlyTokenLimit',
      'warnThresholdPercent',
      'usedUsd',
      'remainingUsd',
      'usdUsedPercent',
      'usedTokens',
      'remainingTokens',
      'tokenUsedPercent',
      'status',
    ]) ||
    value.source !== 'user-budget'
  ) {
    return null;
  }
  const scope = BUDGET_SCOPES.includes(value.scope as MobileUsageBudgetScope)
    ? (value.scope as MobileUsageBudgetScope)
    : null;
  const monthUtc = typeof value.monthUtc === 'string' && MONTH_UTC.test(value.monthUtc)
    ? value.monthUtc
    : null;
  const billingModes = [...BILLING_MODES, 'mixed'] as const;
  const billingMode = billingModes.includes(value.billingMode as (typeof billingModes)[number])
    ? (value.billingMode as (typeof billingModes)[number])
    : null;
  const monthlyUsdLimit = nullablePositiveNumber(value.monthlyUsdLimit);
  const monthlyTokenLimit = nullablePositiveInt(value.monthlyTokenLimit);
  const warnThresholdPercent = positiveInt(value.warnThresholdPercent);
  const usedUsd = nonNegativeNumber(value.usedUsd);
  const remainingUsd = nullableNonNegativeNumber(value.remainingUsd);
  const usdUsedPercent = nullableNonNegativeNumber(value.usdUsedPercent);
  const usedTokens = nonNegativeInt(value.usedTokens);
  const remainingTokens = nullableNonNegativeInt(value.remainingTokens);
  const tokenUsedPercent = nullableNonNegativeNumber(value.tokenUsedPercent);
  const status = BUDGET_STATUSES.includes(value.status as MobileUsageBudgetStatus)
    ? (value.status as MobileUsageBudgetStatus)
    : null;
  if (
    scope === null ||
    monthUtc === null ||
    billingMode === null ||
    monthlyUsdLimit === undefined ||
    monthlyTokenLimit === undefined ||
    warnThresholdPercent === null ||
    warnThresholdPercent > 100 ||
    usedUsd === null ||
    remainingUsd === undefined ||
    usdUsedPercent === undefined ||
    usedTokens === null ||
    remainingTokens === undefined ||
    tokenUsedPercent === undefined ||
    status === null
  ) {
    return null;
  }
  if (
    (monthlyUsdLimit === null && (remainingUsd !== null || usdUsedPercent !== null)) ||
    (monthlyUsdLimit !== null && (remainingUsd === null || usdUsedPercent === null)) ||
    (monthlyTokenLimit === null && (remainingTokens !== null || tokenUsedPercent !== null)) ||
    (monthlyTokenLimit !== null && (remainingTokens === null || tokenUsedPercent === null))
  ) {
    return null;
  }
  if (
    monthlyUsdLimit !== null &&
    remainingUsd !== null &&
    usdUsedPercent !== null
  ) {
    const expectedRemaining = Math.max(0, monthlyUsdLimit - usedUsd);
    const expectedPercent = Math.round((usedUsd / monthlyUsdLimit) * 10_000) / 100;
    if (!budgetUsdClose(remainingUsd, expectedRemaining)) return null;
    if (!budgetPercentClose(usdUsedPercent, expectedPercent)) return null;
  }
  if (
    monthlyTokenLimit !== null &&
    remainingTokens !== null &&
    tokenUsedPercent !== null
  ) {
    const expectedRemaining = Math.max(0, monthlyTokenLimit - usedTokens);
    const expectedPercent =
      Math.round((usedTokens / monthlyTokenLimit) * 10_000) / 100;
    if (remainingTokens !== expectedRemaining) return null;
    if (!budgetPercentClose(tokenUsedPercent, expectedPercent)) return null;
  }
  if (
    expectedBudgetStatus(usdUsedPercent, tokenUsedPercent, warnThresholdPercent) !== status
  ) {
    return null;
  }
  return Object.freeze({
    source: 'user-budget',
    scope,
    monthUtc,
    billingMode,
    monthlyUsdLimit,
    monthlyTokenLimit,
    warnThresholdPercent,
    usedUsd,
    remainingUsd,
    usdUsedPercent,
    usedTokens,
    remainingTokens,
    tokenUsedPercent,
    status,
  });
}

function parseSyncMeta(value: unknown): MobileUsageSyncMeta | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['lastSyncedAt', 'hostsSynced', 'hostsTotal', 'stale'])
  ) {
    return null;
  }
  const lastSyncedAt = nullableNonNegativeInt(value.lastSyncedAt);
  const hostsSynced = nonNegativeInt(value.hostsSynced);
  const hostsTotal = nonNegativeInt(value.hostsTotal);
  if (
    lastSyncedAt === undefined ||
    hostsSynced === null ||
    hostsTotal === null ||
    hostsSynced > hostsTotal ||
    typeof value.stale !== 'boolean'
  ) {
    return null;
  }
  return Object.freeze({
    lastSyncedAt,
    hostsSynced,
    hostsTotal,
    stale: value.stale,
  });
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): boolean {
  return new Set(items.map(key)).size === items.length;
}

function parseTruncatedArrays(value: unknown): readonly MobileUsageTruncatedArray[] | null {
  if (!Array.isArray(value) || value.length > MOBILE_USAGE_TRUNCATED_ARRAYS.length) return null;
  const allowed = new Set<unknown>(MOBILE_USAGE_TRUNCATED_ARRAYS);
  if (value.some((entry) => !allowed.has(entry)) || new Set(value).size !== value.length) return null;
  return Object.freeze(MOBILE_USAGE_TRUNCATED_ARRAYS.filter((entry) => value.includes(entry)));
}

export function isMobileUsageRange(value: unknown): value is MobileUsageRange {
  return MOBILE_USAGE_RANGES.includes(value as MobileUsageRange);
}

export function validateMobileUsageOverview(value: unknown): MobileUsageOverview | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'range',
      'generatedAt',
      'totals',
      'byModel',
      'byProvider',
      'byCost',
      'quotas',
      'budgets',
      'syncMeta',
      'truncatedArrays',
    ]) ||
    !isMobileUsageRange(value.range)
  ) {
    return null;
  }
  const generatedAt = nonNegativeInt(value.generatedAt);
  const totals = parseTotals(value.totals);
  const byCost = parseCostBreakdown(value.byCost);
  const syncMeta = parseSyncMeta(value.syncMeta);
  const truncatedArrays = parseTruncatedArrays(value.truncatedArrays);
  if (
    generatedAt === null ||
    totals === null ||
    byCost === null ||
    syncMeta === null ||
    truncatedArrays === null ||
    !Array.isArray(value.byModel) ||
    value.byModel.length > 500 ||
    !Array.isArray(value.byProvider) ||
    value.byProvider.length > MOBILE_USAGE_PROVIDERS.length ||
    !Array.isArray(value.quotas) ||
    value.quotas.length > 256 ||
    !Array.isArray(value.budgets) ||
    value.budgets.length < 1 ||
    value.budgets.length > BUDGET_SCOPES.length
  ) {
    return null;
  }
  const byModel = value.byModel.map(parseModelBreakdown);
  const byProvider = value.byProvider.map(parseProviderBreakdown);
  const quotas = value.quotas.map(parseQuota);
  const budgets = value.budgets.map(parseBudget);
  if (
    byModel.some((entry) => entry === null) ||
    byProvider.some((entry) => entry === null) ||
    quotas.some((entry) => entry === null) ||
    budgets.some((entry) => entry === null)
  ) {
    return null;
  }
  const models = byModel as MobileUsageModelBreakdown[];
  const providers = byProvider as MobileUsageProviderBreakdown[];
  const quotaRows = quotas as MobileUsageQuota[];
  const budgetRows = budgets as MobileUsageBudget[];
  if (
    !uniqueBy(models, (entry) => `${entry.provider}\u0000${entry.model}`) ||
    !uniqueBy(providers, (entry) => entry.provider) ||
    !uniqueBy(quotaRows, (entry) => `${entry.hostId}\u0000${entry.provider}\u0000${entry.limitId}`) ||
    !uniqueBy(budgetRows, (entry) => entry.scope) ||
    budgetRows[0]?.scope !== 'global' ||
    !closeEnough(totals.nativeCostUsd, byCost.nativeUsd) ||
    !closeEnough(
      totals.estimatedCostUsd,
      byCost.estimatedApiUsd + byCost.estimatedSubscriptionUsd,
    ) ||
    !closeEnough(totals.totalKnownCostUsd, byCost.totalKnownUsd) ||
    totals.unpricedTokens !== byCost.unpricedTokens ||
    totals.unpricedSessions !== byCost.unpricedSessions
  ) {
    return null;
  }
  return Object.freeze({
    range: value.range,
    generatedAt,
    totals,
    byModel: Object.freeze(models),
    byProvider: Object.freeze(providers),
    byCost,
    quotas: Object.freeze(quotaRows),
    budgets: Object.freeze(budgetRows),
    syncMeta,
    truncatedArrays,
  });
}
