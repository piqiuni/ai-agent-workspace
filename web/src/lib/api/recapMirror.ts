import { request } from './core';
import type { RecapDirectModelSettings } from './recap';

export type MirrorPeriodKind = 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface RecapMirrorConfig {
  enabled: boolean;
  rootDir: string | null;
  updatedAt: number | null;
}

export type MirrorValidationResult =
  | { valid: true; rootDir: string; realRootDir: string }
  | { valid: false; code: string; error: string };

export interface MirrorSyncEntry {
  status: 'synced' | 'skipped';
  periodKind: MirrorPeriodKind;
  periodKey: string;
  relativePath: string;
  path: string;
  reason?: string;
}

export interface MirrorConflictEntry {
  status: 'conflict';
  code: 'marker_conflict';
  periodKind: MirrorPeriodKind;
  periodKey: string;
  relativePath: string;
  path: string;
  existingDigest: string;
  reason: string;
}

export interface MirrorErrorEntry {
  status: 'error';
  code: string;
  periodKind: MirrorPeriodKind;
  periodKey: string;
  relativePath?: string;
  error: string;
}

export type MirrorSyncResult = MirrorSyncEntry | MirrorConflictEntry | MirrorErrorEntry;

export interface MirrorSyncAllResult {
  rootDir: string;
  synced: MirrorSyncEntry[];
  skipped: MirrorSyncEntry[];
  conflicts: MirrorConflictEntry[];
  errors: MirrorErrorEntry[];
  totals: {
    synced: number;
    skipped: number;
    conflicts: number;
    errors: number;
  };
}

export interface SafeDirectModelEndpoint {
  id: string;
  displayName: string;
  protocol: string;
  networkClass: string;
  authMode: string;
  enabled: boolean;
  credentialConfigured: boolean;
  available: boolean;
  models: Array<{
    modelId: string;
    source: 'discovered' | 'manual';
    streaming: 'supported' | 'unsupported' | 'unknown';
  }>;
}

export interface DirectModelValidationIssue {
  code: string;
  field: string;
  message: string;
}

export interface DirectModelValidationResult {
  available: boolean;
  errors: DirectModelValidationIssue[];
  micro?: { endpointId: string; displayName: string; protocol: string; modelId: string };
  synthesis?: { endpointId: string; displayName: string; protocol: string; modelId: string };
}

export const recapMirrorApi = {
  getMirrorConfig: () =>
    request<{ config: RecapMirrorConfig }>('/recap/mirror/config'),
  saveMirrorConfig: (input: { enabled: boolean; rootDir: string | null }) =>
    request<{ config: RecapMirrorConfig; validation: MirrorValidationResult | null }>(
      '/recap/mirror/config',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    ),
  validateMirrorRoot: (rootDir: string) =>
    request<MirrorValidationResult>('/recap/mirror/config/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rootDir }),
    }),
  syncAllMirror: (rootDir?: string) =>
    request<MirrorSyncAllResult>('/recap/mirror/sync-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rootDir ? { rootDir } : {}),
    }),
  listDirectModelEndpoints: () =>
    request<{ endpoints: SafeDirectModelEndpoint[] }>('/recap/executors/models'),
  validateDirectModelConfig: (config: RecapDirectModelSettings) =>
    request<DirectModelValidationResult>('/recap/executors/direct-model/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    }),
};
