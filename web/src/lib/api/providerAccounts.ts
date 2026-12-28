import { jsonBody, request } from './core';
import {
  providerRelayOpsApi,
  type CliWritebackApplyResponse,
  type CliWritebackBackupFileMeta,
  type CliWritebackBackupMeta,
  type CliWritebackDiffFile,
  type CliWritebackFileKey,
  type CliWritebackPreviewResponse,
  type CliWritebackRollbackResponse,
  type NewApiCredentialTier,
  type NewApiErrorCode,
  type NewApiOverviewResponse,
  type NewApiPricingModel,
  type NewApiPricingResponse,
  type NewApiTokensResponse,
  type NewApiTokenSummary,
  type NewApiUnitAssumption,
  type RelayBoundNewApiTokenSummary,
  type RelayListUpdateResponse,
} from './providerRelayOps';

export type {
  CliWritebackApplyResponse,
  CliWritebackBackupFileMeta,
  CliWritebackBackupMeta,
  CliWritebackDiffFile,
  CliWritebackFileKey,
  CliWritebackPreviewResponse,
  CliWritebackRollbackResponse,
  NewApiCredentialTier,
  NewApiErrorCode,
  NewApiOverviewResponse,
  NewApiPricingModel,
  NewApiPricingResponse,
  NewApiTokensResponse,
  NewApiTokenSummary,
  NewApiUnitAssumption,
  RelayBoundNewApiTokenSummary,
  RelayListUpdateResponse,
};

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

export type CodexWireApi = 'responses' | 'chat';

export interface CodexRelayMetadata {
  baseUrl: string;
  wireApi: CodexWireApi;
  defaultModel: string | null;
  providerKey: string;
}

export interface CodexAccountSummary {
  id: string;
  label: string;
  email: string | null;
  authMode: 'chatgpt-oauth' | 'api-key' | 'relay';
  planType: string | null;
  accountId: string | null;
  maskedSecret: string | null;
  relay?: CodexRelayMetadata | null;
  syncedModelGateway?: boolean;
  syncedRelayQuota?: boolean;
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

export type ClaudeAuthMode = 'claude-oauth' | 'relay';
export type ClaudeAuthEnvField = 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY';

export interface ClaudeRelayMetadata {
  baseUrl: string;
  authField: ClaudeAuthEnvField;
  defaultModel: string | null;
}

export interface ClaudeAccountSummary {
  id: string;
  label: string;
  email: string | null;
  authMode: ClaudeAuthMode;
  maskedSecret: string | null;
  relay: ClaudeRelayMetadata | null;
  syncedModelGateway: boolean;
  syncedRelayQuota: boolean;
  isActive: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ClaudeAccountsOverview {
  currentPresent: boolean;
  activeAccountId: string | null;
  accounts: ClaudeAccountSummary[];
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
  claude?: ClaudeAccountsOverview;
  relays?: RelayStationSummary[];
  agyRelay?: AgyRelayStatus;
  autoSwitch: AutoSwitchView;
}

export type RelayTargetId = 'codex' | 'claude-code' | 'agy';
export type RelayStationKind = 'relay' | 'official' | 'local';
export type RelayStationAdapter = 'generic' | 'newapi' | 'sub2api' | 'litellm';
export type RelayNetworkClass = 'loopback' | 'owner-private' | 'public-https';
export type RelayScopeId = 'cli' | 'chat' | 'image' | 'audio' | 'usage-read';

export interface RelayImportSourceSummary {
  sourceType: string;
  originLabel: string;
  candidateId: string;
  importedAt: number;
  lastSyncedAt: number | null;
}

export type LocalCliSourceType =
  | 'codex-config'
  | 'codex-auth'
  | 'codex-oauth'
  | 'claude-settings'
  | 'claude-oauth'
  | 'env';

export type LocalCliNonImportableReason =
  | 'oauth_cli_only'
  | 'missing_api_key'
  | 'missing_base_url'
  | 'invalid_url';

export interface LocalCliCandidateDto {
  candidateId: string;
  sourceType: LocalCliSourceType;
  configOriginLabel: string;
  label: string;
  kind: RelayStationKind;
  baseUrl: string | null;
  networkClass: RelayNetworkClass | null;
  wireApi: CodexWireApi;
  claudeAuthField: ClaudeAuthEnvField;
  defaultModel: string | null;
  targets: RelayTargetId[];
  maskedKeyHint: string | null;
  importable: boolean;
  nonImportableReason: LocalCliNonImportableReason | null;
  alreadyImportedStationId: string | null;
  keyDriftedFromImported: boolean;
}

export interface LocalCliDiscoveryResponse {
  candidates: LocalCliCandidateDto[];
}

export interface RelayStationSummary {
  id: string;
  name: string;
  baseUrl: string;
  codexUrl: string;
  claudeUrl: string;
  agyUrl: string;
  maskedApiKey: string;
  defaultModel: string | null;
  wireApi: CodexWireApi;
  claudeAuthField: ClaudeAuthEnvField;
  targets: RelayTargetId[];
  appliedTargets: RelayTargetId[];
  discoveredModels: string[];
  lastTestedAt: number | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  syncedModelGateway: boolean;
  syncedRelayQuota: boolean;
  kind?: RelayStationKind;
  adapter?: RelayStationAdapter;
  networkClass?: RelayNetworkClass;
  scopes?: RelayScopeId[];
  credentialRevision?: number;
  encryptedAtRest?: boolean;
  managementConfigured?: boolean;
  managementUserId?: string | null;
  maskedManagementToken?: string | null;
  managementCredentialRevision?: number;
  boundNewApiToken?: RelayBoundNewApiTokenSummary | null;
  importSource?: RelayImportSourceSummary | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgyRelayStatus {
  enabled: boolean;
  stationId: string | null;
  label: string | null;
  baseUrl: string | null;
  defaultModel: string | null;
  maskedApiKey: string | null;
  updatedAt: number | null;
}

export interface RelayStationsListResponse {
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
}

export interface CreateRelayStationInput {
  name?: string;
  baseUrl: string;
  apiKey: string;
  defaultModel?: string | null;
  wireApi?: CodexWireApi;
  claudeAuthField?: ClaudeAuthEnvField;
  targets?: RelayTargetId[];
  kind?: RelayStationKind;
  adapter?: RelayStationAdapter;
  networkClass?: RelayNetworkClass;
  scopes?: RelayScopeId[];
}

export interface UpdateRelayStationInput {
  name?: string;
  baseUrl?: string;
  apiKey?: string;
  defaultModel?: string | null;
  wireApi?: CodexWireApi;
  claudeAuthField?: ClaudeAuthEnvField;
  targets?: RelayTargetId[];
  kind?: RelayStationKind;
  adapter?: RelayStationAdapter;
  networkClass?: RelayNetworkClass;
  scopes?: RelayScopeId[];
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
  addCodexRelayAccount: (input: {
    label: string;
    baseUrl: string;
    apiKey: string;
    wireApi?: CodexWireApi;
    defaultModel?: string;
    syncModelGateway?: boolean;
    syncRelayQuota?: boolean;
  }) =>
    request<{ snapshot: ProviderAccountsSnapshot; syncWarnings?: string[] }>(
      '/provider-accounts/codex/relay',
      jsonBody(input),
    ),
  snapshotCurrentClaudeAccount: (label?: string) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      '/provider-accounts/claude/snapshot-current',
      jsonBody({ label }),
    ),
  addClaudeRelayAccount: (input: {
    label: string;
    baseUrl: string;
    apiKey: string;
    authField?: ClaudeAuthEnvField;
    defaultModel?: string;
    syncModelGateway?: boolean;
    syncRelayQuota?: boolean;
  }) =>
    request<{ snapshot: ProviderAccountsSnapshot; syncWarnings?: string[] }>(
      '/provider-accounts/claude/relay',
      jsonBody(input),
    ),
  switchClaudeAccount: (accountId: string) =>
    request<{ backedUpPrevious: boolean; snapshot: ProviderAccountsSnapshot }>(
      '/provider-accounts/claude/switch',
      jsonBody({ accountId }),
    ),
  renameClaudeAccount: (id: string, label: string) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      `/provider-accounts/claude/${encodeURIComponent(id)}`,
      { method: 'PATCH', ...jsonBody({ label }) },
    ),
  deleteClaudeAccount: (id: string, force = false) =>
    request<{ snapshot: ProviderAccountsSnapshot }>(
      `/provider-accounts/claude/${encodeURIComponent(id)}${force ? '?force=1' : ''}`,
      { method: 'DELETE' },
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
  listRelayStations: () =>
    request<RelayStationsListResponse>('/provider-accounts/relays'),
  createRelayStation: (input: CreateRelayStationInput) =>
    request<{ station: RelayStationSummary } & RelayStationsListResponse>(
      '/provider-accounts/relays',
      jsonBody(input),
    ),
  updateRelayStation: (id: string, input: UpdateRelayStationInput) =>
    request<{ station: RelayStationSummary } & RelayStationsListResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}`,
      { method: 'PUT', ...jsonBody(input) },
    ),
  deleteRelayStation: (id: string) =>
    request<{ ok: boolean } & RelayStationsListResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  applyRelayStation: (
    id: string,
    input: {
      targets: RelayTargetId[];
      syncModelGateway?: boolean;
      syncRelayQuota?: boolean;
    },
  ) =>
    request<
      {
        appliedTargets: RelayTargetId[];
        warnings: string[];
        snapshot: ProviderAccountsSnapshot;
      } & RelayStationsListResponse
    >(`/provider-accounts/relays/${encodeURIComponent(id)}/apply`, jsonBody(input)),
  discoverRelayModels: (id: string) =>
    request<
      {
        ok: boolean;
        models: string[];
        error: string | null;
        station: RelayStationSummary;
      } & RelayStationsListResponse
    >(`/provider-accounts/relays/${encodeURIComponent(id)}/discover-models`, jsonBody({})),
  disableAgyRelay: () =>
    request<{ ok: boolean } & RelayStationsListResponse>(
      '/provider-accounts/relays/agy/disable',
      jsonBody({}),
    ),
  discoverLocalCliProviders: () =>
    request<LocalCliDiscoveryResponse>('/provider-accounts/relays/discover-local'),
  importLocalCliProvider: (candidateId: string) =>
    request<{ station: RelayStationSummary } & RelayStationsListResponse>(
      '/provider-accounts/relays/import-local',
      jsonBody({ candidateId }),
    ),
  resyncLocalCliProvider: (stationId: string) =>
    request<{ station: RelayStationSummary } & RelayStationsListResponse>(
      `/provider-accounts/relays/${encodeURIComponent(stationId)}/resync-local`,
      jsonBody({}),
    ),
  ...providerRelayOpsApi,
};
