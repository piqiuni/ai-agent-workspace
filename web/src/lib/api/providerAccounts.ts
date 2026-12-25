import { jsonBody, request } from './core';

export type AgyQuotaGroupId = 'gemini' | 'claude-gpt';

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
  authMode: 'chatgpt-oauth' | 'api-key';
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
  action: 'switched' | 'checked' | 'skipped' | 'error';
  fromEmail: string | null;
  toEmail: string | null;
  reason: string;
  remainingPercent: number | null;
}

export interface AutoSwitchStatus {
  running: boolean;
  currentTier: 'normal' | 'low' | 'critical' | 'stopped';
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

export const providerAccountsApi = {
  providerAccounts: () => request<ProviderAccountsSnapshot>('/provider-accounts'),
  switchAgyAccount: (accountId: string, restartRunning = false) =>
    request<{
      snapshot: ProviderAccountsSnapshot;
      restarted: boolean;
      resumedCount: number;
      switchedToEmail: string;
    }>('/provider-accounts/agy/switch', jsonBody({ accountId, restartRunning })),
  refreshAgyQuotas: () =>
    request<{
      refreshed: boolean;
      warning: string | null;
      snapshot: ProviderAccountsSnapshot;
    }>('/provider-accounts/agy/refresh', jsonBody({})),
  snapshotCurrentAgyAccount: (label?: string) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      '/provider-accounts/agy/snapshot-current',
      jsonBody({ label }),
    ),
  updateAgyAccountTier: (id: string, subscriptionTier: string | null) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      `/provider-accounts/agy/${encodeURIComponent(id)}`,
      { method: 'PATCH', ...jsonBody({ subscriptionTier }) },
    ),
  deleteAgyAccount: (id: string, force = false) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      `/provider-accounts/agy/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    ),
  snapshotCurrentCodexAccount: (label?: string) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      '/provider-accounts/codex/snapshot-current',
      jsonBody({ label }),
    ),
  addCodexApiKeyAccount: (label: string, apiKey: string) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      '/provider-accounts/codex/api-key',
      jsonBody({ label, apiKey }),
    ),
  switchCodexAccount: (accountId: string) =>
    request<{ backedUpPrevious: boolean; snapshot: ProviderAccountsSnapshot }>(
      '/provider-accounts/codex/switch',
      jsonBody({ accountId }),
    ),
  renameCodexAccount: (id: string, label: string) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      `/provider-accounts/codex/${encodeURIComponent(id)}`,
      { method: 'PATCH', ...jsonBody({ label }) },
    ),
  deleteCodexAccount: (id: string, force = false) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      `/provider-accounts/codex/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' },
    ),
  updateAutoSwitchConfig: (patch: {
    enabled?: boolean;
    thresholdPercent?: number;
    watchGroups?: AgyQuotaGroupId[];
    normalIntervalSec?: number;
    lowIntervalSec?: number;
    criticalIntervalSec?: number;
    restartOnlyRunning?: boolean;
    webhookUrl?: string | null;
    clearWebhook?: boolean;
  }) =>
    request<{ snapshot: ProviderAccountsSnapshot }>('/provider-accounts/auto-switch', {
      method: 'PUT',
      ...jsonBody(patch),
    }),
  checkAutoSwitchNow: () =>
    request<{
      switched: boolean;
      reason: string;
      switchedToEmail: string | null;
      snapshot: ProviderAccountsSnapshot;
    }>('/provider-accounts/auto-switch/check-now', jsonBody({})),
};
