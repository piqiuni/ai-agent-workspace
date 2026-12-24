export const MOBILE_USAGE_RANGES = ['today', '7d', '30d', 'all'] as const;
export type MobileUsageRange = (typeof MOBILE_USAGE_RANGES)[number];
export const MOBILE_USAGE_TRUNCATED_ARRAYS = ['byModel', 'quotas'] as const;
export type MobileUsageTruncatedArray = (typeof MOBILE_USAGE_TRUNCATED_ARRAYS)[number];

export const MOBILE_USAGE_PROVIDERS = [
  'codex',
  'claude-code',
  'agy',
  'delegation',
] as const;
export type MobileUsageProviderId = (typeof MOBILE_USAGE_PROVIDERS)[number];

export type MobileUsageQuotaProviderId = Exclude<MobileUsageProviderId, 'delegation'>;
export type MobileUsageBillingMode = 'api' | 'subscription';
export type MobileUsageCostSource = 'native' | 'estimated' | 'unpriced' | 'mixed';
export type MobileUsageBudgetScope = 'global' | MobileUsageProviderId;
export type MobileUsageBudgetStatus = 'ok' | 'warn' | 'exceeded' | 'unconfigured';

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
  readonly source: 'native-rate-limit';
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
  readonly source: 'user-budget';
  readonly scope: MobileUsageBudgetScope;
  readonly monthUtc: string;
  readonly billingMode: MobileUsageBillingMode | 'mixed';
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
 * Mobile public projection only. It intentionally omits full session rows,
 * workspace paths, raw errors, daily series, and Gateway owner settings.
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

export type MobileUsageGatewayErrorCode =
  | 'permission-denied'
  | 'unsupported'
  | 'offline'
  | 'invalid'
  | 'unknown'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'timeout';

export class MobileUsageGatewayError extends Error {
  readonly code: MobileUsageGatewayErrorCode;

  constructor(code: MobileUsageGatewayErrorCode) {
    super(code);
    this.name = 'MobileUsageGatewayError';
    this.code = code;
  }
}

/**
 * Read-only by construction. Synchronization and pricing edits remain on
 * Windows and are not part of the mobile usage client contract.
 */
export interface MobileUsageGatewayClient {
  readOverview(input: {
    readonly range: MobileUsageRange;
  }): Promise<unknown>;
}

export type MobileUsagePhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'stale'
  | 'offline'
  | 'error'
  | 'permission-denied'
  | 'unsupported'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'timeout'
  | 'disposed';

export type MobileUsageErrorCode =
  | 'usage_invalid'
  | 'usage_unavailable'
  | 'usage_unknown'
  | 'usage_offline'
  | 'usage_permission_denied'
  | 'usage_unsupported'
  | 'usage_revoked'
  | 'usage_auth_rejected'
  | 'usage_incompatible'
  | 'usage_timeout';

export type MobileUsageTone = 'neutral' | 'success' | 'warning' | 'danger' | 'unknown';
export type MobileUsageCostCoverage = 'none' | 'complete' | 'partial' | 'unpriced';

export interface MobileUsageCostRow {
  readonly kind: 'native' | 'estimated-api' | 'estimated-subscription' | 'unpriced';
  /** Null means unpriced or unknown. Callers must render "unknown", never $0. */
  readonly amountUsd: number | null;
  readonly estimated: boolean;
}

export interface MobileUsageQuotaWindowProjection extends MobileUsageQuotaWindow {
  readonly tone: MobileUsageTone;
}

export interface MobileUsageQuotaProjection {
  readonly key: string;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly provider: MobileUsageQuotaProviderId;
  readonly limitId: string;
  readonly limitLabel: string | null;
  readonly planType: string | null;
  readonly primary: MobileUsageQuotaWindowProjection | null;
  readonly secondary: MobileUsageQuotaWindowProjection | null;
  readonly credits: MobileUsageQuota['credits'];
  readonly spendControlReached: boolean | null;
  readonly sampledAt: number;
  readonly tone: MobileUsageTone;
}

export interface MobileUsageBudgetProjection extends MobileUsageBudget {
  readonly tone: MobileUsageTone;
}

export interface MobileUsageCostProjection {
  readonly coverage: MobileUsageCostCoverage;
  readonly nativeUsd: number;
  readonly estimatedApiUsd: number;
  readonly estimatedSubscriptionUsd: number;
  readonly totalKnownUsd: number;
  readonly unpricedTokens: number;
  readonly unpricedSessions: number;
  readonly rows: readonly MobileUsageCostRow[];
}

export interface MobileUsageSummaryProjection {
  readonly range: MobileUsageRange;
  readonly generatedAt: number;
  readonly isEmpty: boolean;
  readonly alertTone: MobileUsageTone;
  readonly totals: MobileUsageTokenTotals;
  readonly cost: MobileUsageCostProjection;
  readonly unpricedModels: readonly string[];
  readonly mixedModels: readonly string[];
  readonly unknownModelPresent: boolean;
  readonly models: readonly MobileUsageModelBreakdown[];
  readonly providers: readonly MobileUsageProviderBreakdown[];
  readonly quotas: readonly MobileUsageQuotaProjection[];
  readonly budgets: readonly MobileUsageBudgetProjection[];
  readonly sync: {
    readonly state: 'fresh' | 'stale' | 'never';
    readonly lastSyncedAt: number | null;
    readonly hostsSynced: number;
    readonly hostsTotal: number;
  };
  readonly truncatedArrays: readonly MobileUsageTruncatedArray[];
}

export interface MobileUsageState {
  readonly phase: MobileUsagePhase;
  readonly range: MobileUsageRange;
  readonly overview: MobileUsageOverview | null;
  readonly summary: MobileUsageSummaryProjection | null;
  readonly cached: boolean;
  readonly errorCode: MobileUsageErrorCode | null;
  readonly revision: number;
}

export const INITIAL_MOBILE_USAGE_STATE: MobileUsageState = Object.freeze({
  phase: 'idle',
  range: '7d',
  overview: null,
  summary: null,
  cached: false,
  errorCode: null,
  revision: 0,
});
