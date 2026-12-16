import type { ProviderId } from '../../../../../server/src/contracts.js';
import type { PairingScopeType } from '../../../../../server/src/deviceTranscript.js';

export type ProfileSchemaVersion = 'profile-v1';

export type ProfileFieldClassification =
  | 'syncable'
  | 'reference'
  | 'local-only'
  | 'authorization'
  | 'unknown';

export type ProfilePermission = 'readonly' | 'workspace' | 'full';
export type ProfileCodexSshTransport = 'proxy' | 'managed-websocket';
export type ProfileMode = 'default' | 'plan' | 'accept-edits' | 'auto';
export type ProfileSecretRefKind = 'keychain' | 'env' | 'file';
export type ProfileMcpTransport =
  | 'stdio'
  | 'http'
  | 'sse'
  | 'streamable-http'
  | 'websocket';

export type ProfileUnknownValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'array'
  | 'object'
  | 'null';

export interface ProfileMcpServer {
  name: string;
  transport: ProfileMcpTransport;
  command?: string;
  url?: string;
}

export interface ProfileSyncableFields {
  defaultModel?: string;
  defaultMode?: ProfileMode;
  reasoningEffort?: string;
  endpointBaseUrl?: string;
  defaultPermission?: ProfilePermission;
  mcpServers?: ProfileMcpServer[];
  codexSshTransport?: ProfileCodexSshTransport;
  systemPrompt?: string;
}

export interface ProfileSecretRef {
  kind: ProfileSecretRefKind;
  name: string;
}

export interface ProfileReferenceFields {
  secretRefs?: ProfileSecretRef[];
  cliExecutable?: string;
  hostAliases?: string[];
  workspacePaths?: string[];
}

export interface ProfileUnknownField {
  field: string;
  valueType: ProfileUnknownValueType;
  classification: 'unknown';
}

export interface ProfileWorkspacePathDeclaration {
  path: string;
  status: 'unresolved';
}

export interface ProfileHostBinding {
  hostId: string;
  profileId: string;
  boundRevision: number;
  boundAt: number;
  lastAppliedAt?: number | null;
  lastApplyStatus?: 'applied' | 'failed' | 'skipped' | null;
  lastApplyDigest?: string | null;
  lastApplyError?: string | null;
}

export interface ProfileV1 {
  id: string;
  schemaVersion: ProfileSchemaVersion;
  providerId: ProviderId;
  displayName: string;
  revision: number;
  digest: string;
  syncable: ProfileSyncableFields;
  reference: ProfileReferenceFields;
  unknownFields: ProfileUnknownField[];
  pathDeclarations: ProfileWorkspacePathDeclaration[];
  hostBindings: ProfileHostBinding[];
  createdAt: number;
  updatedAt: number;
}

export interface ProfileCreateInput {
  schemaVersion?: ProfileSchemaVersion;
  providerId: ProviderId;
  displayName: string;
  syncable?: ProfileSyncableFields;
  reference?: ProfileReferenceFields;
  unknownFields?: ProfileUnknownField[];
}

export interface ProfileUpdateInput extends ProfileCreateInput {
  expectedRevision: number;
  expectedDigest?: string;
}

export interface ProfileRevisionConflict {
  profileId: string;
  expectedRevision: number;
  currentRevision: number;
  currentDigest: string;
  incomingDigest: string;
  resolution: 'explicit_user_choice_required';
}

export interface ProfilesListResponse {
  profiles: ProfileV1[];
}

export interface ProfileResponse {
  profile: ProfileV1;
}

export interface ProfileUpdateResponse {
  profile: ProfileV1;
  unchanged: boolean;
  converged?: boolean;
}

export interface ProfileDeleteResponse {
  deleted: true;
  profileId: string;
}

export interface ProfileBindResponse {
  binding: ProfileHostBinding;
  profile: ProfileV1;
}

export interface ProfileUnbindResponse {
  unbound: true;
  profileId: string;
  hostId: string;
  profile: ProfileV1;
}

export type SecretBundleScopeType = PairingScopeType;

export interface SecretBundleRecipientMeta {
  recipientDeviceId: string;
  recipientKeyEpoch: number;
  wrapAlg: 'X25519-HKDF-SHA256-AES-256-GCM';
}

export interface OwnerSecretBundleBase {
  bundleId: string;
  scopeType: SecretBundleScopeType;
  scopeId: string;
  currentRevision: number;
  currentKeyEpoch: number;
  createdByDeviceId: string;
  senderDeviceId: string;
  senderKeyFingerprint: string;
  recipientCount: number;
  aadSha256: string;
  ciphertextSha256: string;
  recipientsDigest: string;
  manifestTranscriptHash: string;
  createdAt: number;
  updatedAt: number;
}

/** Owner read-only metadata summary; never carries ciphertext, wrapped keys, or signatures. */
export interface OwnerSecretBundleSummary extends OwnerSecretBundleBase {
  recipientDeviceIds: string[];
}

/** Owner read-only metadata detail; never carries ciphertext, wrapped keys, or signatures. */
export interface OwnerSecretBundleDetail extends OwnerSecretBundleBase {
  recipients: SecretBundleRecipientMeta[];
}

export interface SecretBundlesFilter {
  scopeType?: SecretBundleScopeType;
  scopeId?: string;
}

export interface SecretBundlesListResponse {
  bundles: OwnerSecretBundleSummary[];
}

export interface SecretBundleDetailResponse {
  bundle: OwnerSecretBundleDetail;
}
