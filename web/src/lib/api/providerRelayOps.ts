import { jsonBody, request } from './core';
import type { AgyRelayStatus, RelayStationSummary, RelayTargetId } from './providerAccounts';

export type NewApiErrorCode =
  | 'waf_blocked'
  | 'auth_failed'
  | 'unsupported'
  | 'timeout'
  | 'tls_error'
  | 'invalid_json'
  | 'upstream_error'
  | 'response_too_large'
  | 'network_error';

export type NewApiCredentialTier = 'management' | 'token_fallback';
export type NewApiUnitAssumption = 'server_reported' | 'default_500000';

export interface RelayBoundNewApiTokenSummary {
  tokenId: string;
  name: string;
  group: string | null;
  boundAt: number;
}

export interface NewApiOverviewResponse {
  ok: boolean;
  credentialTier: NewApiCredentialTier;
  remainingQuotaUnits: number | null;
  usedQuotaUnits: number | null;
  unlimitedQuota: boolean;
  quotaPerUnit: number | null;
  unitAssumption: NewApiUnitAssumption | null;
  remainingUsd: number | null;
  usedUsd: number | null;
  group: string | null;
  username: string | null;
  requestCount: number | null;
  errorCode: NewApiErrorCode | null;
  error: string | null;
  fetchedAt: number;
}

export interface NewApiPricingModel {
  modelName: string;
  quotaType: number | null;
  modelRatio: number | null;
  completionRatio: number | null;
  modelPrice: number | null;
  enableGroups: string[];
  supportedEndpointTypes: string[];
}

export interface NewApiPricingResponse {
  ok: boolean;
  models: NewApiPricingModel[];
  groupRatios: Record<string, number>;
  usableGroups: Record<string, string>;
  errorCode: NewApiErrorCode | null;
  error: string | null;
  fetchedAt: number;
}

export interface NewApiTokenSummary {
  id: string;
  name: string;
  status: number | null;
  maskedKey: string;
  keyAvailable: boolean;
  remainQuotaUnits: number | null;
  usedQuotaUnits: number | null;
  unlimitedQuota: boolean;
  group: string | null;
  expiredTime: number | null;
  createdTime: number | null;
  modelLimitsEnabled: boolean;
}

export interface NewApiTokensResponse {
  ok: boolean;
  page: number;
  size: number;
  total: number | null;
  tokens: NewApiTokenSummary[];
  errorCode: NewApiErrorCode | null;
  error: string | null;
  fetchedAt: number;
}

export interface RelayListUpdateResponse {
  station: RelayStationSummary;
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
}

export type CliWritebackFileKey = 'codex-auth' | 'codex-config' | 'claude-settings' | 'agy-active';

export interface CliWritebackDiffFile {
  fileKey: CliWritebackFileKey;
  target: RelayTargetId;
  label: string;
  existed: boolean;
  changed: boolean;
  sha256Before: string;
  diffLines: string[];
  truncated: boolean;
}

export interface CliWritebackPreviewResponse {
  stationId: string;
  stationName: string;
  targets: RelayTargetId[];
  warnings: string[];
  expectedDigests: Record<string, string>;
  files: CliWritebackDiffFile[];
}

export interface CliWritebackBackupFileMeta {
  fileKey: CliWritebackFileKey;
  label: string;
  existed: boolean;
  sizeBytes: number;
}

export interface CliWritebackBackupMeta {
  backupId: string;
  stationId: string;
  stationName: string;
  targets: RelayTargetId[];
  createdAt: number;
  files: CliWritebackBackupFileMeta[];
}

export interface CliWritebackApplyResponse {
  ok: true;
  backup: CliWritebackBackupMeta;
  appliedTargets: RelayTargetId[];
  warnings: string[];
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
}

export interface CliWritebackRollbackResponse {
  ok: true;
  backupId: string;
  restoredFiles: CliWritebackFileKey[];
  stations: RelayStationSummary[];
  agyRelay: AgyRelayStatus;
}

export const providerRelayOpsApi = {
  setRelayManagementCredential: (
    id: string,
    input: { managementUserId?: string | null; managementToken?: string | null; clear?: boolean },
  ) =>
    request<RelayListUpdateResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/management-credential`,
      { method: 'PUT', ...jsonBody(input) },
    ),
  getNewApiOverview: (id: string) =>
    request<NewApiOverviewResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/newapi/overview`,
    ),
  getNewApiPricing: (id: string) =>
    request<NewApiPricingResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/newapi/pricing`,
    ),
  listNewApiTokens: (id: string, page = 0, size = 100) =>
    request<NewApiTokensResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/newapi/tokens?p=${encodeURIComponent(String(page))}&size=${encodeURIComponent(String(size))}`,
    ),
  bindNewApiToken: (
    id: string,
    tokenId: string,
    input: { mode?: 'update' | 'create_sibling'; name?: string; targets?: RelayTargetId[] } = {},
  ) =>
    request<{ mode: 'update' | 'create_sibling' } & RelayListUpdateResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/newapi/tokens/${encodeURIComponent(tokenId)}/bind`,
      jsonBody(input),
    ),
  previewCliWriteback: (id: string, targets: RelayTargetId[]) =>
    request<CliWritebackPreviewResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/cli-writeback/preview`,
      jsonBody({ targets }),
    ),
  applyCliWriteback: (
    id: string,
    input: { targets: RelayTargetId[]; expectedDigests: Record<string, string>; confirmed: boolean },
  ) =>
    request<CliWritebackApplyResponse>(
      `/provider-accounts/relays/${encodeURIComponent(id)}/cli-writeback/apply`,
      jsonBody(input),
    ),
  listCliWritebackBackups: () =>
    request<{ backups: CliWritebackBackupMeta[] }>('/provider-accounts/relays/cli-writeback/backups'),
  rollbackCliWriteback: (input: { backupId: string; confirmed: boolean }) =>
    request<CliWritebackRollbackResponse>(
      '/provider-accounts/relays/cli-writeback/rollback',
      jsonBody(input),
    ),
};
