export type AgyQuotaGroupId = "gemini" | "claude-gpt";

export interface AgyAccountQuotaBucket {
  bucketId: string;
  window: string;
  remainingPercent: number | null;
  resetsAt: string | null;
  observedAt: number | null;
}

export interface AgyQuotaGroupSummary {
  groupKey: AgyQuotaGroupId;
  displayName: string;
  minRemainingPercent: number | null;
  buckets: AgyAccountQuotaBucket[];
}

export interface AgyAccountSummary {
  id: string;
  email: string;
  name: string | null;
  isActive: boolean;
  activeDrift: boolean;
  tokenSynced: boolean;
  subscriptionTier: string | null;
  subscriptionTierManual: boolean;
  subscriptionTierAuto: string | null;
  isForbidden: boolean;
  forbiddenReason: string | null;
  disabled: boolean;
  lastUsedAt: number | null;
  quotaUpdatedAt: number | null;
  expiryTimestamp: number | null;
  quotaGroups: AgyQuotaGroupSummary[];
  minRemainingPercent: number | null;
}

export interface AgyAccountsOverview {
  available: boolean;
  currentAccountId: string | null;
  activeDrift: boolean;
  authEmail: string | null;
  accounts: AgyAccountSummary[];
}

export interface CodexRateLimitsSummary {
  primaryRemainingPercent: number | null;
  primaryResetsAt: number | null;
  secondaryRemainingPercent: number | null;
  secondaryResetsAt: number | null;
  sampledAt: number | null;
}

export interface CodexAccountSummary {
  id: string;
  label: string;
  email: string | null;
  authMode: "chatgpt-oauth" | "api-key";
  planType: string | null;
  accountId: string | null;
  maskedSecret: string | null;
  isActive: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  rateLimits: CodexRateLimitsSummary | null;
}

export interface CodexAccountsOverview {
  currentPresent: boolean;
  activeAccountId: string | null;
  accounts: CodexAccountSummary[];
}

export interface AutoSwitchConfigDto {
  enabled: boolean;
  thresholdPercent: number;
  watchGroups: AgyQuotaGroupId[];
  normalIntervalSec: number;
  lowIntervalSec: number;
  criticalIntervalSec: number;
  restartOnlyRunning: boolean;
  webhookConfigured: boolean;
  updatedAt: number;
}

export interface AutoSwitchLogEntry {
  timestamp: number;
  action: "switched" | "checked" | "skipped" | "error";
  fromEmail: string | null;
  toEmail: string | null;
  reason: string;
  remainingPercent: number | null;
}

export interface AutoSwitchStatus {
  running: boolean;
  currentTier: "normal" | "low" | "critical" | "stopped";
  nextIntervalSec: number;
  lastCheckAt: number | null;
  lastSwitchAt: number | null;
  lastError: string | null;
  logs: AutoSwitchLogEntry[];
}

export interface AutoSwitchView {
  config: AutoSwitchConfigDto;
  status: AutoSwitchStatus;
}

export interface ProviderAccountsSnapshot {
  agy: AgyAccountsOverview;
  codex: CodexAccountsOverview;
  autoSwitch: AutoSwitchView;
}

export class ProviderAccountError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
