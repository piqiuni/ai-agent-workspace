import { createHash } from "node:crypto";
import { roundUsd, sanitizeUsageText } from "../../usage/pricing.js";
import type {
  UsageBudgetStatus,
  UsageCostBreakdown,
  UsageModelBreakdown,
  UsageOverviewResponse,
  UsageProviderBreakdown,
  UsageQuotaItem,
  UsageQuotaWindowView,
  UsageRange,
  UsageTokenTotals,
} from "../../usage/types.js";
import {
  MOBILE_USAGE_PROVIDERS,
  MOBILE_USAGE_RANGES,
  MobileUsageProjectionError,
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
} from "./types.js";

const QUOTA_PROVIDERS: readonly MobileUsageQuotaProviderId[] = ["codex", "claude-code", "agy"];
const BUDGET_SCOPES: readonly MobileUsageBudgetScope[] = ["global", ...MOBILE_USAGE_PROVIDERS];
const BILLING_MODES = ["api", "subscription"] as const;
const COST_SOURCES: readonly MobileUsageCostSource[] = ["native", "estimated", "unpriced"];
const MAX_MODELS = 500;
const MAX_QUOTAS = 256;

const SECRET_TEXT =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|secret|cookie|authorization)\s*[:=]|\bBearer\s+\S+|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{8,})/i;
const ABSOLUTE_PATH =
  /(?:^|[\s"'`=(])(?:[A-Za-z]:[\\/]|\\\\[^\\s]+\\|\/(?:Users|home|root|tmp|var|etc|opt|mnt|private|Volumes|srv|usr|bin|Applications|Library)(?:\/|$)|\/Volumes\/|file:\/\/)/i;
const URL_TEXT = /\b(?:https?|wss?):\/\//i;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MONTH_UTC = /^\d{4}-(?:0[1-9]|1[0-2])$/;

function invalid(): never {
  throw new MobileUsageProjectionError();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid();
  return value;
}

function positiveInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalid();
  return value;
}

function nonNegativeNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) invalid();
  return value;
}

function nullableNonNegativeInt(value: unknown): number | null {
  return value === null ? null : nonNegativeInt(value);
}

function nullableNonNegativeNumber(value: unknown): number | null {
  return value === null ? null : nonNegativeNumber(value);
}

function nullablePositiveInt(value: unknown): number | null {
  return value === null ? null : positiveInt(value);
}

function nullablePositiveNumber(value: unknown): number | null {
  return value === null ? null : positiveNumber(value);
}

function positiveNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) invalid();
  return value;
}

function rateOrNull(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) invalid();
  return value;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function timestamp(value: unknown): number {
  const parsed = nonNegativeInt(value);
  return parsed;
}

function hashSuffix(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 12);
}

function safeMobileId(value: unknown, prefix: "host" | "limit"): string {
  if (typeof value !== "string" || value.length === 0) invalid();
  if (SAFE_ID.test(value) && !value.includes("..") && !SECRET_TEXT.test(value)) return value;
  return `${prefix}-${hashSuffix(value)}`;
}

function safeMobileText(
  value: unknown,
  max: number,
  fallback: string,
): string {
  const fallbackText = sanitizeUsageText(fallback, max) || "unknown";
  if (typeof value !== "string" || value.trim().length === 0) return fallbackText;
  const withoutUrls = value.replace(/\b(?:https?|wss?):\/\/\S+/gi, " [url-redacted] ");
  const sanitized = sanitizeUsageText(withoutUrls, max).trim();
  if (
    sanitized.length === 0 ||
    sanitized.length > max ||
    /[\u0000-\u001f\u007f]/.test(sanitized) ||
    SECRET_TEXT.test(sanitized) ||
    ABSOLUTE_PATH.test(sanitized) ||
    URL_TEXT.test(sanitized)
  ) {
    return fallbackText;
  }
  return sanitized;
}

function optionalMobileText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") invalid();
  if (value.trim().length === 0) return null;
  const withoutUrls = value.replace(/\b(?:https?|wss?):\/\/\S+/gi, " [url-redacted] ");
  const sanitized = sanitizeUsageText(withoutUrls, max).trim();
  if (
    sanitized.length === 0 ||
    sanitized.length > max ||
    /[\u0000-\u001f\u007f]/.test(sanitized) ||
    SECRET_TEXT.test(sanitized) ||
    ABSOLUTE_PATH.test(sanitized) ||
    URL_TEXT.test(sanitized)
  ) {
    return null;
  }
  return sanitized;
}

function projectRange(value: unknown): MobileUsageRange {
  if (typeof value !== "string" || !(MOBILE_USAGE_RANGES as readonly string[]).includes(value)) {
    invalid();
  }
  return value as MobileUsageRange;
}

function projectProvider(value: unknown): MobileUsageProviderId {
  if (typeof value !== "string" || !(MOBILE_USAGE_PROVIDERS as readonly string[]).includes(value)) {
    invalid();
  }
  return value as MobileUsageProviderId;
}

function projectQuotaProvider(value: unknown): MobileUsageQuotaProviderId {
  if (typeof value !== "string" || !(QUOTA_PROVIDERS as readonly string[]).includes(value)) {
    invalid();
  }
  return value as MobileUsageQuotaProviderId;
}

function projectScope(value: unknown): MobileUsageBudgetScope {
  if (typeof value !== "string" || !(BUDGET_SCOPES as readonly string[]).includes(value)) {
    invalid();
  }
  return value as MobileUsageBudgetScope;
}

function projectCostSource(value: unknown): MobileUsageCostSource {
  if (typeof value !== "string" || !(COST_SOURCES as readonly string[]).includes(value)) {
    invalid();
  }
  return value as MobileUsageCostSource;
}

function projectCostBreakdown(source: UsageCostBreakdown): MobileUsageCostBreakdown {
  const nativeUsd = roundUsd(nonNegativeNumber(source.nativeUsd));
  const estimatedApiUsd = roundUsd(nonNegativeNumber(source.estimatedApiUsd));
  const estimatedSubscriptionUsd = roundUsd(
    nonNegativeNumber(source.estimatedSubscriptionUsd),
  );
  const estimatedUsd = roundUsd(estimatedApiUsd + estimatedSubscriptionUsd);
  const totalKnownUsd = roundUsd(nativeUsd + estimatedUsd);
  return Object.freeze({
    nativeUsd,
    estimatedApiUsd,
    estimatedSubscriptionUsd,
    totalKnownUsd,
    unpricedTokens: nonNegativeInt(source.unpricedTokens),
    unpricedSessions: nonNegativeInt(source.unpricedSessions),
  });
}

function projectTotals(
  source: UsageTokenTotals,
  byCost: MobileUsageCostBreakdown,
): MobileUsageTokenTotals {
  const sessionsCount = nonNegativeInt(source.sessionsCount);
  const totalTokens = nonNegativeInt(source.totalTokens);
  const unpricedTokens = nonNegativeInt(source.unpricedTokens);
  const unpricedSessions = nonNegativeInt(source.unpricedSessions);
  if (unpricedTokens > totalTokens || unpricedSessions > sessionsCount) invalid();
  const estimatedCostUsd = roundUsd(
    byCost.estimatedApiUsd + byCost.estimatedSubscriptionUsd,
  );
  return Object.freeze({
    sessionsCount,
    turnCount: nonNegativeInt(source.turnCount),
    inputTokens: nonNegativeInt(source.inputTokens),
    cachedInputTokens: nonNegativeInt(source.cachedInputTokens),
    cacheWriteTokens: nonNegativeInt(source.cacheWriteTokens),
    outputTokens: nonNegativeInt(source.outputTokens),
    reasoningTokens: nonNegativeInt(source.reasoningTokens),
    totalTokens,
    cacheHitRate: rateOrNull(source.cacheHitRate),
    nativeCostUsd: byCost.nativeUsd,
    estimatedCostUsd,
    totalKnownCostUsd: roundUsd(byCost.nativeUsd + estimatedCostUsd),
    unpricedTokens,
    unpricedSessions,
  });
}

function projectModel(
  source: UsageModelBreakdown,
  usedNames: Set<string>,
): MobileUsageModelBreakdown {
  const provider = projectProvider(source.provider);
  let model = safeMobileText(source.model, 160, "unknown");
  let key = `${provider}\u0000${model}`;
  if (usedNames.has(key)) {
    const suffix = hashSuffix(`${provider}\u0000${source.model ?? ""}`);
    model = `${model.slice(0, 160 - suffix.length - 1)}-${suffix}`;
    key = `${provider}\u0000${model}`;
  }
  usedNames.add(key);
  const sessionsCount = nonNegativeInt(source.sessionsCount);
  const totalTokens = nonNegativeInt(source.totalTokens);
  const inputTokens = nonNegativeInt(source.inputTokens);
  const cachedInputTokens = nonNegativeInt(source.cachedInputTokens);
  const cacheWriteTokens = nonNegativeInt(source.cacheWriteTokens);
  const outputTokens = nonNegativeInt(source.outputTokens);
  const reasoningTokens = nonNegativeInt(source.reasoningTokens);
  const nativeCostUsd = roundUsd(nonNegativeNumber(source.nativeCostUsd));
  const estimatedCostUsd = roundUsd(nonNegativeNumber(source.estimatedCostUsd));
  const totalKnownCostUsd = roundUsd(nativeCostUsd + estimatedCostUsd);
  let costSource = projectCostSource(source.costSource);
  if (costSource === "unpriced" && totalKnownCostUsd !== 0) {
    costSource = nativeCostUsd > 0 ? "native" : "estimated";
  }
  // The mobile contract allows one cost source label per model row. The owner
  // aggregation labels any mixed row as the stronger source (native first),
  // so keep its label and total while keeping the row self-consistent.
  const nativeProjected = costSource === "native" ? totalKnownCostUsd : 0;
  const estimatedProjected = costSource === "estimated" ? totalKnownCostUsd : 0;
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
    cacheHitRate: rateOrNull(source.cacheHitRate),
    nativeCostUsd: nativeProjected,
    estimatedCostUsd: estimatedProjected,
    totalKnownCostUsd: roundUsd(nativeProjected + estimatedProjected),
    costSource,
  });
}

function projectProviderBreakdown(source: UsageProviderBreakdown): MobileUsageProviderBreakdown {
  const provider = projectProvider(source.provider);
  if (!BILLING_MODES.includes(source.billingMode)) invalid();
  const sessionsCount = nonNegativeInt(source.sessionsCount);
  const totalTokens = nonNegativeInt(source.totalTokens);
  const unpricedTokens = nonNegativeInt(source.unpricedTokens);
  const unpricedSessions = nonNegativeInt(source.unpricedSessions);
  if (unpricedTokens > totalTokens || unpricedSessions > sessionsCount) invalid();
  const nativeCostUsd = roundUsd(nonNegativeNumber(source.nativeCostUsd));
  const estimatedCostUsd = roundUsd(nonNegativeNumber(source.estimatedCostUsd));
  return Object.freeze({
    provider,
    billingMode: source.billingMode,
    sessionsCount,
    totalTokens,
    cacheHitRate: rateOrNull(source.cacheHitRate),
    nativeCostUsd,
    estimatedCostUsd,
    totalKnownCostUsd: roundUsd(nativeCostUsd + estimatedCostUsd),
    unpricedTokens,
    unpricedSessions,
  });
}

function projectQuotaWindow(value: unknown): MobileUsageQuotaWindow | null {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) invalid();
  const raw = value as Partial<UsageQuotaWindowView>;
  let usedPercent: number | null = null;
  let remainingPercent: number | null = null;
  if (raw.usedPercent !== null && raw.usedPercent !== undefined) {
    const used = Math.min(100, Math.max(0, nonNegativeNumber(raw.usedPercent)));
    usedPercent = round2(used);
    remainingPercent = round2(100 - usedPercent);
  } else if (raw.remainingPercent !== null && raw.remainingPercent !== undefined) {
    const remaining = Math.min(100, Math.max(0, nonNegativeNumber(raw.remainingPercent)));
    remainingPercent = round2(remaining);
    usedPercent = round2(100 - remainingPercent);
  }
  const windowMinutes = nullablePositiveInt(
    raw.windowMinutes === undefined ? null : raw.windowMinutes,
  );
  const resetsAt = nullableNonNegativeInt(raw.resetsAt === undefined ? null : raw.resetsAt);
  if (usedPercent === null && windowMinutes === null && resetsAt === null) return null;
  return Object.freeze({ usedPercent, remainingPercent, windowMinutes, resetsAt });
}

function projectCredits(value: unknown): MobileUsageQuota["credits"] {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) invalid();
  const booleanOrNull = (entry: unknown): boolean | null => {
    if (entry === null || entry === undefined) return null;
    if (typeof entry !== "boolean") invalid();
    return entry;
  };
  let balance: number | null = null;
  if (value.balance !== null && value.balance !== undefined) {
    if (typeof value.balance !== "number" || !Number.isFinite(value.balance)) invalid();
    balance = value.balance >= 0 ? value.balance : null;
  }
  return Object.freeze({
    hasCredits: booleanOrNull(value.hasCredits),
    unlimited: booleanOrNull(value.unlimited),
    balance,
  });
}

function projectQuota(source: UsageQuotaItem): MobileUsageQuota | null {
  if (source.source !== "native-rate-limit") invalid();
  const hostId = safeMobileId(source.hostId, "host");
  const hostName = safeMobileText(source.hostName, 80, "Host");
  const provider = projectQuotaProvider(source.provider);
  const limitId = safeMobileId(source.limitId, "limit");
  const limitName = optionalMobileText(source.limitName, 80);
  const planType = optionalMobileText(source.planType, 64);
  const primary = projectQuotaWindow(source.primary);
  const secondary = projectQuotaWindow(source.secondary);
  const credits = projectCredits(source.credits);
  let spendControlReached: boolean | null = null;
  if (source.spendControlReached !== null && source.spendControlReached !== undefined) {
    if (typeof source.spendControlReached !== "boolean") invalid();
    spendControlReached = source.spendControlReached;
  }
  if (
    primary === null &&
    secondary === null &&
    credits === null &&
    spendControlReached === null
  ) {
    return null;
  }
  return Object.freeze({
    source: "native-rate-limit",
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
    sampledAt: timestamp(source.sampledAt),
  });
}

function expectedBudgetStatus(
  usdPercent: number | null,
  tokenPercent: number | null,
  warnThresholdPercent: number,
): MobileUsageBudgetStatus {
  if (usdPercent === null && tokenPercent === null) return "unconfigured";
  const worst = Math.max(usdPercent ?? 0, tokenPercent ?? 0);
  if (worst >= 100) return "exceeded";
  if (worst >= warnThresholdPercent) return "warn";
  return "ok";
}

function projectBudget(source: UsageBudgetStatus): MobileUsageBudget {
  if (source.source !== "user-budget") invalid();
  const scope = projectScope(source.scope);
  if (typeof source.monthUtc !== "string" || !MONTH_UTC.test(source.monthUtc)) invalid();
  const billingModes = [...BILLING_MODES, "mixed"] as const;
  if (!billingModes.includes(source.billingMode)) invalid();
  const monthlyUsdLimit = nullablePositiveNumber(source.monthlyUsdLimit);
  const monthlyTokenLimit = nullablePositiveInt(source.monthlyTokenLimit);
  const warnThresholdPercent = positiveInt(source.warnThresholdPercent);
  if (warnThresholdPercent > 100) invalid();
  const usedUsd = roundUsd(nonNegativeNumber(source.usedUsd));
  const remainingUsd = nullableNonNegativeNumber(source.remainingUsd);
  const usdUsedPercent = nullableNonNegativeNumber(source.usdUsedPercent);
  const usedTokens = nonNegativeInt(source.usedTokens);
  const remainingTokens = nullableNonNegativeInt(source.remainingTokens);
  const tokenUsedPercent = nullableNonNegativeNumber(source.tokenUsedPercent);
  if (
    (monthlyUsdLimit === null && (remainingUsd !== null || usdUsedPercent !== null)) ||
    (monthlyUsdLimit !== null && (remainingUsd === null || usdUsedPercent === null)) ||
    (monthlyTokenLimit === null && (remainingTokens !== null || tokenUsedPercent !== null)) ||
    (monthlyTokenLimit !== null && (remainingTokens === null || tokenUsedPercent === null))
  ) {
    invalid();
  }
  const status = expectedBudgetStatus(usdUsedPercent, tokenUsedPercent, warnThresholdPercent);
  return Object.freeze({
    source: "user-budget",
    scope,
    monthUtc: source.monthUtc,
    billingMode: source.billingMode,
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

function projectSyncMeta(source: UsageOverviewResponse["syncMeta"]): MobileUsageSyncMeta {
  if (typeof source.stale !== "boolean") invalid();
  const lastSyncedAt = nullableNonNegativeInt(source.lastSyncedAt);
  const hostsSynced = nonNegativeInt(source.hostsSynced);
  const hostsTotal = Math.max(nonNegativeInt(source.hostsTotal), hostsSynced);
  return Object.freeze({ lastSyncedAt, hostsSynced, hostsTotal, stale: source.stale });
}

export function projectMobileUsageOverview(
  overview: UsageOverviewResponse,
): MobileUsageOverview {
  if (!isRecord(overview)) invalid();
  const range = projectRange(overview.range);
  const generatedAt = timestamp(overview.generatedAt);
  const byCost = projectCostBreakdown(overview.byCost);
  const totals = projectTotals(overview.totals, byCost);
  if (totals.nativeCostUsd !== byCost.nativeUsd) invalid();
  if (totals.estimatedCostUsd !== roundUsd(
    byCost.estimatedApiUsd + byCost.estimatedSubscriptionUsd,
  )) {
    invalid();
  }
  if (totals.totalKnownCostUsd !== byCost.totalKnownUsd) invalid();
  if (totals.unpricedTokens !== byCost.unpricedTokens) invalid();
  if (totals.unpricedSessions !== byCost.unpricedSessions) invalid();
  if (!Array.isArray(overview.byModel) || overview.byModel.length > MAX_MODELS) invalid();
  if (!Array.isArray(overview.byProvider)) invalid();
  if (!Array.isArray(overview.quotas) || overview.quotas.length > MAX_QUOTAS) invalid();
  if (!Array.isArray(overview.budgets)) invalid();

  const usedModelNames = new Set<string>();
  const byModel = overview.byModel.map((item) => projectModel(item, usedModelNames));
  if (new Set(byModel.map((item) => `${item.provider}\u0000${item.model}`)).size !== byModel.length) {
    invalid();
  }
  const byProvider = overview.byProvider.map(projectProviderBreakdown);
  if (new Set(byProvider.map((item) => item.provider)).size !== byProvider.length) invalid();

  const usedQuotaKeys = new Set<string>();
  const quotas: MobileUsageQuota[] = [];
  for (const item of overview.quotas) {
    const quota = projectQuota(item);
    if (!quota) continue;
    const key = `${quota.hostId}\u0000${quota.provider}\u0000${quota.limitId}`;
    if (usedQuotaKeys.has(key)) invalid();
    usedQuotaKeys.add(key);
    quotas.push(quota);
  }

  const budgets = overview.budgets.map(projectBudget);
  if (
    budgets.length < 1 ||
    budgets.length > BUDGET_SCOPES.length ||
    budgets[0]?.scope !== "global" ||
    new Set(budgets.map((item) => item.scope)).size !== budgets.length
  ) {
    invalid();
  }

  return Object.freeze({
    range,
    generatedAt,
    totals,
    byModel: Object.freeze(byModel),
    byProvider: Object.freeze(byProvider),
    byCost,
    quotas: Object.freeze(quotas),
    budgets: Object.freeze(budgets),
    syncMeta: projectSyncMeta(overview.syncMeta),
  });
}

export function isUsageRange(value: unknown): value is UsageRange {
  return typeof value === "string" && (MOBILE_USAGE_RANGES as readonly string[]).includes(value);
}
