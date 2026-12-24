export const MOBILE_USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export type MobileUsageRange = (typeof MOBILE_USAGE_RANGES)[number];
export const MOBILE_USAGE_MAX_CONTROL_BYTES = 64 * 1024;
export const MOBILE_USAGE_TRUNCATED_ARRAYS = ["byModel", "quotas"] as const;
export type MobileUsageTruncatedArray = (typeof MOBILE_USAGE_TRUNCATED_ARRAYS)[number];

export const MOBILE_USAGE_PROVIDERS = [
  "codex",
  "claude-code",
  "agy",
  "delegation",
] as const;
export type MobileUsageProviderId = (typeof MOBILE_USAGE_PROVIDERS)[number];

export type MobileUsageQuotaProviderId = Exclude<MobileUsageProviderId, "delegation">;
export type MobileUsageBillingMode = "api" | "subscription";
export type MobileUsageCostSource = "native" | "estimated" | "unpriced" | "mixed";
export type MobileUsageBudgetScope = "global" | MobileUsageProviderId;
export type MobileUsageBudgetStatus = "ok" | "warn" | "exceeded" | "unconfigured";

export interface MobileUsageTokenTotals {
  readonly sessionsCount: number;
  readonly turnCount: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly nativeCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly totalKnownCostUsd: number;
  readonly unpricedTokens: number;
  readonly unpricedSessions: number;
}

export interface MobileUsageCostBreakdown {
  readonly nativeUsd: number;
  readonly estimatedApiUsd: number;
  readonly estimatedSubscriptionUsd: number;
  readonly totalKnownUsd: number;
  readonly unpricedTokens: number;
  readonly unpricedSessions: number;
}

export interface MobileUsageModelBreakdown {
  readonly model: string;
  readonly provider: MobileUsageProviderId;
  readonly sessionsCount: number;
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheHitRate: number | null;
  readonly nativeCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly totalKnownCostUsd: number;
  readonly costSource: MobileUsageCostSource;
}

export interface MobileUsageProviderBreakdown {
  readonly provider: MobileUsageProviderId;
  readonly billingMode: MobileUsageBillingMode;
  readonly sessionsCount: number;
  readonly totalTokens: number;
  readonly cacheHitRate: number | null;
  readonly nativeCostUsd: number;
  readonly estimatedCostUsd: number;
  readonly totalKnownCostUsd: number;
  readonly unpricedTokens: number;
  readonly unpricedSessions: number;
}

export interface MobileUsageQuotaWindow {
  readonly usedPercent: number | null;
  readonly remainingPercent: number | null;
  readonly windowMinutes: number | null;
  readonly resetsAt: number | null;
}

export interface MobileUsageQuota {
  readonly source: "native-rate-limit";
  readonly hostId: string;
  readonly hostName: string;
  readonly provider: MobileUsageQuotaProviderId;
  readonly limitId: string;
  readonly limitName: string | null;
  readonly planType: string | null;
  readonly primary: MobileUsageQuotaWindow | null;
  readonly secondary: MobileUsageQuotaWindow | null;
  readonly credits: {
    readonly hasCredits: boolean | null;
    readonly unlimited: boolean | null;
    readonly balance: number | null;
  } | null;
  readonly spendControlReached: boolean | null;
  readonly sampledAt: number;
}

export interface MobileUsageBudget {
  readonly source: "user-budget";
  readonly scope: MobileUsageBudgetScope;
  readonly monthUtc: string;
  readonly billingMode: MobileUsageBillingMode | "mixed";
  readonly monthlyUsdLimit: number | null;
  readonly monthlyTokenLimit: number | null;
  readonly warnThresholdPercent: number;
  readonly usedUsd: number;
  readonly remainingUsd: number | null;
  readonly usdUsedPercent: number | null;
  readonly usedTokens: number;
  readonly remainingTokens: number | null;
  readonly tokenUsedPercent: number | null;
  readonly status: MobileUsageBudgetStatus;
}

export interface MobileUsageSyncMeta {
  readonly lastSyncedAt: number | null;
  readonly hostsSynced: number;
  readonly hostsTotal: number;
  readonly stale: boolean;
}

/**
 * Mobile public projection only. It intentionally excludes timezone, daily
 * series, subscription windows, owner/settings fields, raw errors, and
 * pricing metadata from the Gateway owner response.
 */
export interface MobileUsageOverview {
  readonly range: MobileUsageRange;
  readonly generatedAt: number;
  readonly totals: MobileUsageTokenTotals;
  readonly byModel: readonly MobileUsageModelBreakdown[];
  readonly byProvider: readonly MobileUsageProviderBreakdown[];
  readonly byCost: MobileUsageCostBreakdown;
  readonly quotas: readonly MobileUsageQuota[];
  readonly budgets: readonly MobileUsageBudget[];
  readonly syncMeta: MobileUsageSyncMeta;
  readonly truncatedArrays: readonly MobileUsageTruncatedArray[];
}

export class MobileUsageProjectionError extends Error {
  readonly code = "usage_projection_invalid";

  constructor() {
    super("usage_projection_invalid");
    this.name = "MobileUsageProjectionError";
  }
}
