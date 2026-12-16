import type { ProviderId } from '../../../../../server/src/contracts.js';
import type {
  ProfileHostBinding,
  ProfilePermission,
  ProfileV1,
} from './profiles';

export interface ProfileTargetView {
  hostId: string;
  hostName: string;
  hostKind: 'local' | 'ssh' | 'ws' | 'agent';
  bound: boolean;
  capabilities: {
    providerId: ProviderId;
    hostId: string;
    hostName: string;
    hostKind: 'local' | 'ssh' | 'ws' | 'agent';
    providerEnabled: boolean;
    runtimeStatus: string;
    version: string | null;
    fields: Array<{
      field: string;
      state: 'supported' | 'unsupported' | 'unknown';
      reason: string | null;
      verification: string;
    }>;
  };
  diff: Array<{ field: string; value: string; state: 'supported' | 'unsupported' | 'unknown' }>;
}

export interface ProfileTargetsResponse {
  profile: ProfileV1;
  targets: ProfileTargetView[];
}

export interface ProfileApplyResponse {
  profile: ProfileV1;
  binding: ProfileHostBinding | null;
  apply: {
    hostId: string;
    capabilities: ProfileTargetView['capabilities'];
    sessionInput: {
      provider: ProviderId;
      model: string | null;
      effort: string | null;
      permission: ProfilePermission | 'default';
      mode: string | null;
      systemPrompt: string | null;
      workspaceId: string | null;
    };
    warnings: string[];
  };
}

export interface ProfileSyncResponse {
  profile: ProfileV1;
  results: Array<{
    hostId: string;
    status: 'applied' | 'failed';
    apply?: ProfileApplyResponse['apply'];
    code?: string;
    error?: string;
  }>;
  applied: number;
  failed: number;
}

export type CliNativeFieldKind = 'text' | 'enum';

export interface CliNativeFieldDescriptor {
  path: string;
  label: string;
  kind: CliNativeFieldKind;
  choices?: readonly string[];
  maxLength?: number;
}

export interface CliNativeConfigRevision {
  digest: string;
  size: number;
  mtimeMs: number | null;
}

export interface CliNativeBackupView {
  backupId: string;
  createdAt: number;
  size: number;
  digest: string;
}

export interface CliNativeConfigView {
  provider: ProviderId;
  hostId: string;
  available: boolean;
  code: string | null;
  reason: string | null;
  pathLabel: string;
  exists: boolean;
  fields: Record<string, string>;
  unknownFieldCount: number;
  revision: CliNativeConfigRevision | null;
  fieldsSupported: CliNativeFieldDescriptor[];
  backups: CliNativeBackupView[];
  effectiveAt: 'next-session';
}

export interface CliNativePreviewResponse {
  provider: ProviderId;
  hostId: string;
  pathLabel: string;
  revision: CliNativeConfigRevision;
  nextDigest: string;
  diff: Array<{ field: string; current: string; target: string; changed: boolean }>;
  unknownFieldCount: number;
}

export interface CliNativeApplyResponse {
  provider: ProviderId;
  hostId: string;
  applied: true;
  backupId: string;
  revision: CliNativeConfigRevision;
  validation: 're-read' | 'cli-version';
  effectiveAt: 'next-session';
  fields: Record<string, string>;
}

export interface CliNativeBackupsResponse {
  provider: ProviderId;
  hostId: string;
  backups: CliNativeBackupView[];
}
