import type { CodexRateLimitsSnapshot } from "../sessions.js";

export type UsageProviderId = "codex" | "claude-code" | "agy" | "delegation";
export type UsageQuotaProviderId = "codex" | "claude-code" | "agy";
export type UsageBillingMode = "api" | "subscription";
export type UsageCostSource = "native" | "estimated" | "unpriced";
export type UsageRange = "today" | "7d" | "30d" | "all";
export type UsageSessionSort =
  | "title"
  | "host"
  | "model"
  | "turns"
  | "duration"
  | "tokens"
  | "cacheHit"
  | "cost"
  | "recent";
export type UsageSortDir = "asc" | "desc";

export const USAGE_PROVIDERS: readonly UsageProviderId[] = [
  "codex",
  "claude-code",
  "agy",
  "delegation",
];

export const USAGE_RANGES: readonly UsageRange[] = ["today", "7d", "30d", "all"];

export const USAGE_SESSION_SORTS: readonly UsageSessionSort[] = [
  "title",
  "host",
  "model",
  "turns",
  "duration",
  "tokens",
  "cacheHit",
  "cost",
  "recent",
];

export const USAGE_SORT_DIRS: readonly UsageSortDir[] = ["asc", "desc"];

export const USAGE_PARSER_VERSION = 5;

export interface UsageTimeZone {
  offsetMinutes: number;
  tzName: string | null;
}

export interface UsageSpeedBucket {
  ts: number;
  tps: number;
  tokens: number;
  concurrency: number;
}

export type UsageSpeedActivityState = "streaming" | "thinking" | "idle";
export type UsageTpsMode = "end_to_end" | "post_ttft";

export type UsageTpsMetricState = "available" | "stale" | "unavailable";
export type UsageTrustedTpsScope = "active" | "terminal";
export type UsageTpsMetricSource =
  | "provider_usage"
  | "client_stream"
  | "client_dispatch_terminal"
  | "gateway_stream"
  | "gateway_dispatch_terminal";
export type UsageTpsUnavailableReason =
  | "missing_provider_usage"
  | "invalid_provider_interval"
  | "missing_display_samples"
  | "insufficient_display_interval"
  | "missing_dispatch"
  | "missing_terminal"
  | "clock_domain_mismatch"
  | "invalid_timing"
  | "source_stale";

export interface UsageTpsMetric {
  value: number | null;
  unit: "tokens_per_second";
  state: UsageTpsMetricState;
  source: UsageTpsMetricSource;
  clockDomain: string | null;
  clientClockDomain: string | null;
  observedAtClientMonotonicMs: number | null;
  staleAfterMs: number;
  tokens: number | null;
  windowMs: number | null;
  reason: UsageTpsUnavailableReason | null;
  contributingTurns?: number;
}

export interface UsageTrustedTpsMetrics {
  provider: UsageTpsMetric;
  display: UsageTpsMetric;
  endToEnd: UsageTpsMetric;
  scope?: UsageTrustedTpsScope;
}

export interface UsageSpeedSessionItem {
  hostId: string;
  hostName: string;
  provider: UsageProviderId;
  sessionId: string;
  model: string | null;
  active: boolean;
  activityState?: UsageSpeedActivityState;
  currentTps: number;
  endToEndTps?: number;
  postTtftTps?: number;
  ttftMs?: number | null;
  outputTokens60s: number;
  totalTokens60s: number;
  lastEventAt: number;
  trustedTps?: UsageTrustedTpsMetrics;
}

export interface UsageSpeedHostItem {
  hostId: string;
  hostName: string;
  activeConcurrency: number;
  currentTps: number;
  endToEndTps?: number;
  postTtftTps?: number;
  ttftMs?: number | null;
  outputTokens60s: number;
  totalTokens60s: number;
  providers: UsageProviderId[];
  trustedTps?: UsageTrustedTpsMetrics;
}

export interface UsageSpeedSnapshot {
  generatedAt: number;
  activeConcurrency: number;
  streamingConcurrency?: number;
  thinkingConcurrency?: number;
  currentTps: number;
  endToEndTps?: number;
  postTtftTps?: number;
  ttftMs?: number | null;
  peakTps60s: number;
  avgTps60s: number;
  outputTokens60s: number;
  totalTokens60s: number;
  slowdownDetected: boolean;
  slowdownReason: string | null;
  sparkline: UsageSpeedBucket[];
  byHost: UsageSpeedHostItem[];
  activeSessions: UsageSpeedSessionItem[];
  trustedTps?: UsageTrustedTpsMetrics;
}

export interface UsageModelPrice {
  inputPer1M: number;
  cachedInputPer1M: number;
  cacheWritePer1M: number;
  outputPer1M: number;
}

export interface UsageBudgetLimit {
  monthlyUsdLimit: number | null;
  monthlyTokenLimit: number | null;
  warnThresholdPercent: number;
}

export interface UsageBudgetsConfig {
  global: UsageBudgetLimit;
  byProvider: Partial<Record<UsageProviderId, UsageBudgetLimit>>;
}

export type UsageSpeedPanelPosition = "pill" | "usage" | "both" | "hidden";

export interface UsageSpeedPanelMetrics {
  concurrency: boolean;
  tps: boolean;
  peakTps: boolean;
  tokenRate: boolean;
  quotaBurn: boolean;
}

export interface UsageSpeedPanelConfig {
  enabled: boolean;
  position: UsageSpeedPanelPosition;
  hostIds: string[];
  metrics: UsageSpeedPanelMetrics;
  refreshSec: 3 | 5 | 10 | 15 | 30 | 60;
  tpsMode?: UsageTpsMode;
}

export interface UsageUserSettings {
  pricingOverrides: Record<string, UsageModelPrice>;
  providerModes: Partial<Record<UsageProviderId, UsageBillingMode>>;
  budgets: UsageBudgetsConfig;
  remotePricingUrl: string | null;
  modelAliases: Record<string, string>;
  speedPanel: UsageSpeedPanelConfig;
}

export type RelayQuotaAdapterId = "sub2api";

export interface RelayQuotaAvailableAccount {
  id: string;
  name: string;
  baseUrl: string;
  maskedApiKey: string;
  adapter: string;
  networkClass: string;
}

export interface RelayQuotaMonitorConfig {
  id: string;
  name: string;
  adapter: RelayQuotaAdapterId;
  baseUrl: string;
  refreshIntervalSec: number;
  enabled: boolean;
  providerAccountId?: string | null;
  secretConfigured: boolean;
  maskedSecret: string | null;
  createdAt: number;
  updatedAt: number;
}

export type RelayQuotaSnapshotStatus =
  | "ok"
  | "unknown"
  | "no_key"
  | "timeout"
  | "http_error"
  | "tls_error"
  | "invalid_json"
  | "unsupported"
  | "stale";

export interface RelayQuotaSnapshot {
  configId: string;
  status: RelayQuotaSnapshotStatus;
  account: string | null;
  currency: string | null;
  remaining: number | null;
  used: number | null;
  limit: number | null;
  resetAt: number | null;
  sampledAt: number | null;
  stale: boolean;
  errorCode: string | null;
  error: string | null;
}

export interface RelayQuotaListResponse {
  monitors: RelayQuotaMonitorConfig[];
  snapshots: RelayQuotaSnapshot[];
  availableAccounts?: RelayQuotaAvailableAccount[];
}

export interface UsageRemotePricingMeta {
  sourceUrl: string;
  defaultUrl: string;
  fetchedAt: number | null;
  modelCount: number;
  lastError: string | null;
}

export interface UsageTokenTotals {
  sessionsCount: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  unpricedTokens: number;
  unpricedSessions: number;
  avgRpm: number;
  avgTpm: number;
}

export interface UsageDailyModelSlice {
  model: string;
  provider: UsageProviderId;
  tokens: number;
  costUsd: number;
}

export interface UsageDailyPoint {
  day: string;
  dayUtc: string;
  sessionsCount: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  byModel: UsageDailyModelSlice[];
}

export interface UsageModelBreakdown {
  model: string;
  provider: UsageProviderId;
  sessionsCount: number;
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  costSource: UsageCostSource;
}

export interface UsageProviderBreakdown {
  provider: UsageProviderId;
  billingMode: UsageBillingMode;
  sessionsCount: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  unpricedTokens: number;
  unpricedSessions: number;
}

export interface UsageCostBreakdown {
  nativeUsd: number;
  estimatedApiUsd: number;
  estimatedSubscriptionUsd: number;
  totalKnownUsd: number;
  unpricedTokens: number;
  unpricedSessions: number;
}

export interface UsageQuotaWindowView {
  usedPercent: number | null;
  remainingPercent: number | null;
  windowMinutes: number | null;
  resetsAt: number | null;
  isResetting?: boolean;
  projectedExhaustedAt?: number | null;
  bucketId?: string | null;
  label?: string | null;
}

export interface UsageSubscriptionWindowSummary {
  provider: UsageQuotaProviderId;
  planType: string | null;
  detectionSource: "rollout-rate-limits" | "local-cache" | "local-window" | "agy-cli";
  tokens5h: number;
  sessions5h: number;
  tokens7d: number;
  sessions7d: number;
  primary: UsageQuotaWindowView | null;
  secondary: UsageQuotaWindowView | null;
  sampledAt: number;
  noQuotaReason?: "api-key-direct" | null;
}

export interface UsageQuotaItem {
  source: "native-rate-limit";
  hostId: string;
  hostName: string;
  provider: UsageQuotaProviderId;
  limitId: string;
  limitName: string | null;
  planType: string | null;
  primary: UsageQuotaWindowView | null;
  secondary: UsageQuotaWindowView | null;
  buckets?: UsageQuotaWindowView[];
  credits: {
    hasCredits: boolean | null;
    unlimited: boolean | null;
    balance: number | null;
  } | null;
  spendControlReached: boolean | null;
  sampledAt: number;
  windowUsage?: {
    tokens5h: number;
    sessions5h: number;
    tokens7d: number;
    sessions7d: number;
  } | null;
  detectionSource?: "rollout-rate-limits" | "local-cache" | "local-window" | "agy-cli";
  noQuotaReason?: "api-key-direct" | null;
}

export interface UsageBudgetStatus {
  source: "user-budget";
  scope: "global" | UsageProviderId;
  month: string;
  monthUtc: string;
  billingMode: UsageBillingMode | "mixed";
  monthlyUsdLimit: number | null;
  monthlyTokenLimit: number | null;
  warnThresholdPercent: number;
  usedUsd: number;
  remainingUsd: number | null;
  usdUsedPercent: number | null;
  usedTokens: number;
  remainingTokens: number | null;
  tokenUsedPercent: number | null;
  status: "ok" | "warn" | "exceeded" | "unconfigured";
}

export interface UsageSyncMeta {
  lastSyncedAt: number | null;
  hostsSynced: number;
  hostsTotal: number;
  stale: boolean;
  pricingFetchedAt: number | null;
  pricingStale: boolean;
}

export interface UsageOverviewHostBreakdown {
  hostId: string;
  hostName: string;
  sessionsCount: number;
  totalTokens: number;
  totalKnownCostUsd: number;
}

export interface UsageOverviewResponse {
  range: UsageRange;
  generatedAt: number;
  timezone: UsageTimeZone;
  totals: UsageTokenTotals;
  daily: UsageDailyPoint[];
  byModel: UsageModelBreakdown[];
  byProvider: UsageProviderBreakdown[];
  byHost?: UsageOverviewHostBreakdown[];
  byCost: UsageCostBreakdown;
  quotas: UsageQuotaItem[];
  subscriptionWindows?: UsageSubscriptionWindowSummary[];
  budgets: UsageBudgetStatus[];
  syncMeta: UsageSyncMeta;
}

export interface UsageHostRow {
  hostId: string;
  hostName: string;
  hostKind: "local" | "ssh" | "agent" | "unknown";
  enabled: boolean;
  providers: UsageProviderId[];
  sessionsCount: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  unpricedSessions: number;
  lastActivityAt: number | null;
  lastSyncedAt: number | null;
}

export interface UsageHostsResponse {
  range: UsageRange;
  hosts: UsageHostRow[];
}

export interface UsageModelUsageSlice {
  model: string;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number | null;
  costSource?: UsageCostSource;
}

export interface UsageSessionRow {
  hostId: string;
  hostName: string;
  provider: UsageProviderId;
  sessionId: string;
  title: string;
  workspaceLabel: string | null;
  model: string | null;
  models: string[];
  modelUsage?: UsageModelUsageSlice[];
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number | null;
  estimatedCostUsd: number | null;
  displayCostUsd: number | null;
  costSource: UsageCostSource;
  billingMode: UsageBillingMode;
  startedAt: number | null;
  lastActivityAt: number;
  durationMs: number | null;
  syncedAt: number;
}

export interface UsageSessionsResponse {
  range: UsageRange;
  total: number;
  sessions: UsageSessionRow[];
}

export interface UsageSessionDetailResponse {
  session: UsageSessionRow;
  contextWindow: {
    used: number | null;
    peakUsed: number | null;
    size: number | null;
  } | null;
  pricingApplied: {
    matchedRule: string | null;
    source: "override" | "remote" | "builtin" | "native" | "none";
    price: UsageModelPrice | null;
  };
  sampledAt: number;
}

export type UsageSyncWarningCode =
  | "host_disabled"
  | "host_unreachable"
  | "timeout"
  | "partial_scan"
  | "unsupported_host";

export interface UsageSyncWarning {
  hostId: string;
  hostName: string;
  code: UsageSyncWarningCode;
  message: string;
}

export interface UsageSyncResponse {
  syncedHosts: number;
  updatedSessions: number;
  skippedUnchanged: number;
  syncedAt: number;
  warnings: UsageSyncWarning[];
}

export interface UsagePricingCatalogEntry {
  model: string;
  provider: UsageProviderId;
  price: UsageModelPrice;
}

export interface UsageSettingsResponse {
  settings: UsageUserSettings;
  defaultPricing: UsagePricingCatalogEntry[];
  remotePricing: UsageRemotePricingMeta;
  unpricedModels: string[];
  updatedAt: number | null;
}

export interface UsageSettingsUpdateResponse extends UsageSettingsResponse {
  recalculatedSessions: number;
}

export interface UsagePricingRefreshResponse extends UsageSettingsResponse {
  refreshed: boolean;
  fallbackUsed: boolean;
  error: string | null;
  recalculatedSessions: number;
}

export interface UsageLedgerRecord {
  userId: string;
  hostId: string;
  provider: UsageProviderId;
  sessionId: string;
  hostName: string;
  workspacePath: string | null;
  title: string;
  model: string | null;
  models: string[];
  modelUsage?: UsageModelUsageSlice[];
  parserVersion: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  nativeCostUsd: number | null;
  estimatedCostUsd: number | null;
  costSource: UsageCostSource;
  startedAt: number | null;
  lastActivityAt: number;
  sourceMtimeMs: number;
  sourceSize: number;
  syncedAt: number;
}

export interface UsageLedgerUpsert {
  hostId: string;
  provider: UsageProviderId;
  sessionId: string;
  hostName: string;
  workspacePath: string | null;
  title: string;
  model: string | null;
  models?: string[];
  modelUsage?: UsageModelUsageSlice[];
  parserVersion?: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  nativeCostUsd: number | null;
  startedAt: number | null;
  lastActivityAt: number;
  sourceMtimeMs: number;
  sourceSize: number;
}

export interface UsageQuotaUpsert {
  hostId: string;
  provider: UsageQuotaProviderId;
  snapshot: CodexRateLimitsSnapshot;
  sampledAt: number;
}

export interface UsageQuotaRecord {
  userId: string;
  hostId: string;
  provider: UsageQuotaProviderId;
  limitId: string;
  limitName: string | null;
  planType: string | null;
  primaryUsedPercent: number | null;
  primaryWindowMinutes: number | null;
  primaryResetsAt: number | null;
  secondaryUsedPercent: number | null;
  secondaryWindowMinutes: number | null;
  secondaryResetsAt: number | null;
  creditsHasCredits: boolean | null;
  creditsUnlimited: boolean | null;
  creditsBalance: number | null;
  spendControlReached: boolean | null;
  sampledAt: number;
}

export type UsageCursorMap = Record<string, [number, number]>;

export interface HostCollectionResult {
  sessions: UsageLedgerUpsert[];
  quotas: UsageQuotaUpsert[];
  skippedUnchanged: number;
  warnings: UsageSyncWarning[];
}

export class UsageApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "UsageApiError";
  }
}
