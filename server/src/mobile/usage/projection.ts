import { createHash } from "node:crypto";
import { roundUsd } from "../../usage/pricing.js";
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
  MOBILE_USAGE_MAX_CONTROL_BYTES,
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
  type MobileUsageTruncatedArray,
} from "./types.js";

const QUOTA_PROVIDERS: readonly MobileUsageQuotaProviderId[] = ["codex", "claude-code", "agy"];
const BUDGET_SCOPES: readonly MobileUsageBudgetScope[] = ["global", ...MOBILE_USAGE_PROVIDERS];
const BUDGET_STATUSES: readonly MobileUsageBudgetStatus[] = [
  "ok",
  "warn",
  "exceeded",
  "unconfigured",
];
const BILLING_MODES = ["api", "subscription"] as const;
const COST_SOURCES: readonly MobileUsageCostSource[] = [
  "native",
  "estimated",
  "unpriced",
  "mixed",
];
const MAX_MODELS = 500;
const MAX_QUOTAS = 256;
const RESPONSE_ENVELOPE_OVERHEAD_BYTES =
  Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo: "00000000-0000-4000-8000-000000000000",
      ok: true,
      result: null,
    }),
    "utf8",
  ) - 4;
export const MOBILE_USAGE_MAX_RESULT_BYTES =
  MOBILE_USAGE_MAX_CONTROL_BYTES - RESPONSE_ENVELOPE_OVERHEAD_BYTES;

const SECRET_TEXT =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|encryption[_-]?key|client[_-]?key|app[_-]?key|ssh[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|token|password|passwd|passphrase|secret|cookie|cookies|set-cookie|authorization|credential|credentials|clientSecret|apiKey)\s*[:=]|\bBearer\s+\S+|\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}|\bAKIA[0-9A-Z]{16}\b|\bxox[baprs]-[A-Za-z0-9-]{8,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b|\bAIza[0-9A-Za-z_-]{16,}|\bgsk_[0-9A-Za-z]{16,}|\bxai-[0-9A-Za-z]{16,}|\b(?:ASIA|ABIA|ACCA)[0-9A-Z]{16}\b|\b(?:glpat-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,}))/i;
// Positive allowlist for free-text display fields. Keep this list and the
// mobile usageTextSafety.ts implementation in lockstep.
const CONTROL_OR_FORMAT = /[\p{C}\p{Zl}\p{Zp}]/u;
const ALLOWED_MOBILE_TEXT = /^[\p{L}\p{M}\p{N} ._+\-,&'()/]*$/u;
const SAFE_PATH_SEGMENT = /^[\p{L}\p{M}\p{N}._+-]+$/u;
const RESERVED_PATH_ROOTS = new Set([
  "actions-runner", "app", "applications", "apps", "bin", "boot", "build", "builds",
  "code", "data", "dev", "etc", "github", "home", "lib", "lib32", "lib64", "library",
  "media", "mnt", "nix", "opt", "private", "proc", "project", "projects", "repo",
  "repos", "root", "run", "sbin", "sdcard", "share", "snap", "srv", "storage", "sys",
  "system", "tmp", "user", "users", "usr", "var", "volumes", "windows", "work",
  "workspace", "workspaces", "www",
]);
const IPV4_LITERAL =
  /(?:^|[^0-9])(?:(?:0[xX][0-9a-fA-F]+|[0-9]+)\.){3}(?:0[xX][0-9a-fA-F]+|[0-9]+)(?:$|[^0-9])/;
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

function hasLocalhostLabel(text: string): boolean {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes("localhost");
}

function sliceUtf16Safe(value: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0) return "";
  if (value.length <= maxCodeUnits) return value;
  let end = maxCodeUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

function hasUnsafePathStructure(text: string): boolean {
  if (!text.includes("/")) return false;
  if (text.startsWith("/") || text.endsWith("/") || text.includes("//")) return true;
  for (const segment of text.split("/")) {
    if (
      segment.length === 0 ||
      segment.startsWith(".") ||
      !SAFE_PATH_SEGMENT.test(segment) ||
      RESERVED_PATH_ROOTS.has(segment.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

function normalizeMobileText(value: string, max: number): string | null {
  if (CONTROL_OR_FORMAT.test(value)) return null;
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (normalized.length === 0 || normalized.length > max) return null;
  if (
    !ALLOWED_MOBILE_TEXT.test(normalized) ||
    /(?:^|\s)\.{1,2}(?:\s|$)/.test(normalized) ||
    SECRET_TEXT.test(normalized) ||
    hasUnsafePathStructure(normalized) ||
    hasLocalhostLabel(normalized) ||
    IPV4_LITERAL.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function isUnsafeMobileText(value: string): boolean {
  return normalizeMobileText(value, 1024) === null;
}

function sanitizeMobileText(value: string, max: number): string | null {
  return normalizeMobileText(value, max);
}

function safeMobileId(value: unknown, prefix: "host" | "limit"): string {
  if (typeof value !== "string" || value.length === 0) invalid();
  if (
    SAFE_ID.test(value) &&
    !value.includes("..") &&
    !isUnsafeMobileText(value)
  ) {
    return value;
  }
  return `${prefix}-${hashSuffix(value)}`;
}

function safeMobileText(
  value: unknown,
  max: number,
  fallback: string,
): string {
  const fallbackText = sanitizeMobileText(fallback, max) ?? "unknown";
  if (typeof value !== "string" || value.trim().length === 0) return fallbackText;
  return sanitizeMobileText(value, max) ?? fallbackText;
}

function optionalMobileText(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") invalid();
  if (value.trim().length === 0) return null;
  return sanitizeMobileText(value, max);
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
    let attempt = 0;
    while (true) {
      const hashInput =
        attempt === 0
          ? `${provider}\u0000${source.model ?? ""}`
          : `${provider}\u0000${source.model ?? ""}\u0000${attempt}`;
      const suffix = hashSuffix(hashInput);
      const candidate = `${sliceUtf16Safe(model, 160 - suffix.length - 1)}-${suffix}`;
      const nextModel = sanitizeMobileText(candidate, 160) ?? `unknown-${suffix}`;
      const nextKey = `${provider}\u0000${nextModel}`;
      if (!usedNames.has(nextKey)) {
        model = nextModel;
        key = nextKey;
        break;
      }
      attempt += 1;
    }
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
  const declaredSource = projectCostSource(source.costSource);
  let costSource: MobileUsageCostSource;
  if (nativeCostUsd > 0 && estimatedCostUsd > 0) {
    costSource = "mixed";
  } else if (nativeCostUsd > 0) {
    costSource = "native";
  } else if (estimatedCostUsd > 0) {
    costSource = "estimated";
  } else if (declaredSource === "native" || declaredSource === "estimated") {
    costSource = declaredSource;
  } else {
    costSource = "unpriced";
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
    cacheHitRate: rateOrNull(source.cacheHitRate),
    nativeCostUsd,
    estimatedCostUsd,
    totalKnownCostUsd,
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

function budgetUsdClose(left: number, right: number): boolean {
  return Math.abs(left - right) <= 1e-5;
}

function budgetPercentClose(left: number, right: number): boolean {
  return Math.abs(left - right) <= 0.011;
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
  let declaredStatus: MobileUsageBudgetStatus;
  if (BUDGET_STATUSES.includes(source.status)) {
    declaredStatus = source.status;
  } else {
    invalid();
  }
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
  if (monthlyUsdLimit !== null && remainingUsd !== null && usdUsedPercent !== null) {
    const expectedRemaining = Math.max(0, monthlyUsdLimit - usedUsd);
    const expectedPercent = round2((usedUsd / monthlyUsdLimit) * 100);
    if (!budgetUsdClose(remainingUsd, expectedRemaining)) invalid();
    if (!budgetPercentClose(usdUsedPercent, expectedPercent)) invalid();
  }
  if (monthlyTokenLimit !== null && remainingTokens !== null && tokenUsedPercent !== null) {
    const expectedRemaining = Math.max(0, monthlyTokenLimit - usedTokens);
    const expectedPercent = round2((usedTokens / monthlyTokenLimit) * 100);
    if (remainingTokens !== expectedRemaining) invalid();
    if (!budgetPercentClose(tokenUsedPercent, expectedPercent)) invalid();
  }
  const status = expectedBudgetStatus(usdUsedPercent, tokenUsedPercent, warnThresholdPercent);
  if (declaredStatus !== status) invalid();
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
  const hostsTotal = nonNegativeInt(source.hostsTotal);
  if (hostsSynced > hostsTotal) invalid();
  return Object.freeze({ lastSyncedAt, hostsSynced, hostsTotal, stale: source.stale });
}

export interface MobileUsageProjectionOptions {
  readonly maxResultBytes?: number;
}

function resultBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function largestFittingCount(
  length: number,
  fits: (count: number) => boolean,
): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

export function projectMobileUsageOverview(
  overview: UsageOverviewResponse,
  options: MobileUsageProjectionOptions = {},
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
  const syncMeta = projectSyncMeta(overview.syncMeta);
  const requestedBudget = options.maxResultBytes ?? MOBILE_USAGE_MAX_RESULT_BYTES;
  if (!Number.isSafeInteger(requestedBudget) || requestedBudget <= 0) invalid();
  const maxResultBytes = Math.min(requestedBudget, MOBILE_USAGE_MAX_RESULT_BYTES);
  const resultFor = (
    models: readonly MobileUsageModelBreakdown[],
    quotaRows: readonly MobileUsageQuota[],
  ): MobileUsageOverview => {
    const truncatedArrays: MobileUsageTruncatedArray[] = [];
    if (models.length < byModel.length) truncatedArrays.push("byModel");
    if (quotaRows.length < quotas.length) truncatedArrays.push("quotas");
    return {
      range,
      generatedAt,
      totals,
      byModel: models,
      byProvider,
      byCost,
      quotas: quotaRows,
      budgets,
      syncMeta,
      truncatedArrays: Object.freeze(truncatedArrays),
    };
  };
  const full = resultFor(byModel, quotas);
  let finalModels: readonly MobileUsageModelBreakdown[] = byModel;
  let finalQuotas: readonly MobileUsageQuota[] = quotas;
  if (resultBytes(full) > maxResultBytes) {
    if (resultBytes(resultFor([], [])) > maxResultBytes) invalid();
    const tryTrimModels = (fixedQuotas: readonly MobileUsageQuota[]): boolean => {
      if (resultBytes(resultFor([], fixedQuotas)) > maxResultBytes) return false;
      const count = largestFittingCount(
        byModel.length,
        (candidate) =>
          resultBytes(resultFor(byModel.slice(0, candidate), fixedQuotas)) <= maxResultBytes,
      );
      finalModels = byModel.slice(0, count);
      finalQuotas = fixedQuotas;
      return true;
    };
    const tryTrimQuotas = (fixedModels: readonly MobileUsageModelBreakdown[]): boolean => {
      if (resultBytes(resultFor(fixedModels, [])) > maxResultBytes) return false;
      const count = largestFittingCount(
        quotas.length,
        (candidate) =>
          resultBytes(resultFor(fixedModels, quotas.slice(0, candidate))) <= maxResultBytes,
      );
      finalModels = fixedModels;
      finalQuotas = quotas.slice(0, count);
      return true;
    };
    if (resultBytes(byModel) >= resultBytes(quotas)) {
      if (!tryTrimModels(quotas)) tryTrimQuotas([]);
    } else if (!tryTrimQuotas(byModel)) {
      tryTrimModels([]);
    }
  }
  const final = resultFor(finalModels, finalQuotas);
  return Object.freeze({
    ...final,
    byModel: Object.freeze(finalModels),
    byProvider: Object.freeze(byProvider),
    quotas: Object.freeze(finalQuotas),
    budgets: Object.freeze(budgets),
  });
}

export function isUsageRange(value: unknown): value is UsageRange {
  return typeof value === "string" && (MOBILE_USAGE_RANGES as readonly string[]).includes(value);
}
