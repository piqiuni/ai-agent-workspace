import type { RelayPeerRole } from "../protocol.js";

export const PUBLIC_RELAY_STATE_VERSION = 1 as const;
export const PUBLIC_RELAY_BACKUP_VERSION = 1 as const;
export const PUBLIC_RELAY_OPS_TOKEN_DOMAIN = "sovrel-relay-ops-admin-v1";
export const PUBLIC_RELAY_ACCOUNT_TOKEN_DOMAIN = "sovrel-relay-account-admin-v1";
export const PUBLIC_RELAY_JOIN_CREDENTIAL_DOMAIN = "sovrel-relay-join-credential-v1";
export const PUBLIC_RELAY_PUSH_TOKEN_DOMAIN = "sovrel-relay-push-token-v1";

export const MIN_SECRET_KEY_BYTES = 32;
export const MAX_SECRET_KEY_BYTES = 64;
export const MAX_DISPLAY_NAME_LENGTH = 120;
export const MAX_ROUTE_LABEL_LENGTH = 120;
export const MAX_PUSH_TOKEN_LENGTH = 4096;
export const MIN_PUSH_TOKEN_LENGTH = 16;
export const MAX_CONTROL_BODY_BYTES = 64 * 1024;

export type AccountStatus = "active" | "suspended" | "revoked";
export type DeviceKind = "gateway" | "mobile";
export type DeviceStatus = "active" | "revoked";
export type RouteStatus = "active" | "revoked";
export type PushPlatform = "ios" | "android";
export type PushCredentialStatus = "active" | "invalid" | "revoked";
export type JoinDenyReason =
  | "invalid_request"
  | "unknown_route"
  | "account_inactive"
  | "route_inactive"
  | "device_inactive"
  | "credential_invalid"
  | "credential_expired"
  | "credential_reused"
  | "credential_revoked"
  | "rate_limited"
  | "internal_error";

export type CredentialRevokedReason =
  | "account_action"
  | "device_revoked"
  | "key_rotated"
  | "route_revoked"
  | "rotated";

export type PushCredentialInvalidationReason =
  | "account_action"
  | "device_revoked"
  | "invalid_token"
  | "key_rotated"
  | "route_revoked";

export interface PublicAccountQuotas {
  readonly maxDevices: number;
  readonly maxRoutes: number;
  readonly maxRoutesPerDevice: number;
  readonly maxJoinAttemptsPerWindow: number;
  readonly maxControlRequestsPerWindow: number;
  readonly maxCredentialIssuesPerWindow: number;
}

export const DEFAULT_ACCOUNT_QUOTAS: PublicAccountQuotas = Object.freeze({
  maxDevices: 50,
  maxRoutes: 100,
  maxRoutesPerDevice: 25,
  maxJoinAttemptsPerWindow: 300,
  maxControlRequestsPerWindow: 300,
  maxCredentialIssuesPerWindow: 60,
});

export interface PublicPolicyConfig {
  readonly defaultCredentialTtlMs: number;
  readonly maxCredentialTtlMs: number;
  readonly maxActiveCredentialsPerRoute: number;
  readonly maxCredentialRecordsPerRoute: number;
  readonly rateWindowMs: number;
  readonly joinAttemptsPerIp: number;
  readonly controlRequestsPerIp: number;
  readonly maxInflightControlRequests: number;
  readonly maxAccounts: number;
  readonly maxRateLimiterKeys: number;
}

export const DEFAULT_PUBLIC_POLICY: PublicPolicyConfig = Object.freeze({
  defaultCredentialTtlMs: 120_000,
  maxCredentialTtlMs: 300_000,
  maxActiveCredentialsPerRoute: 4,
  maxCredentialRecordsPerRoute: 64,
  rateWindowMs: 60_000,
  joinAttemptsPerIp: 120,
  controlRequestsPerIp: 240,
  maxInflightControlRequests: 128,
  maxAccounts: 10_000,
  maxRateLimiterKeys: 20_000,
});

export interface PublicRetentionPolicy {
  readonly auditRetentionMs: number;
  readonly accessMetadataRetentionMs: number;
  readonly credentialTombstoneRetentionMs: number;
  readonly pushCredentialTombstoneRetentionMs: number;
  readonly revokedResourceRetentionMs: number;
  readonly maxAuditEntries: number;
  readonly maxAccessMetadataEntries: number;
}

export const DEFAULT_PUBLIC_RETENTION: PublicRetentionPolicy = Object.freeze({
  auditRetentionMs: 90 * 24 * 60 * 60 * 1000,
  accessMetadataRetentionMs: 24 * 60 * 60 * 1000,
  credentialTombstoneRetentionMs: 24 * 60 * 60 * 1000,
  pushCredentialTombstoneRetentionMs: 30 * 24 * 60 * 60 * 1000,
  revokedResourceRetentionMs: 30 * 24 * 60 * 60 * 1000,
  maxAuditEntries: 100_000,
  maxAccessMetadataEntries: 50_000,
});

export interface PublicAccountView {
  readonly accountId: string;
  readonly displayName: string;
  readonly status: AccountStatus;
  readonly quotas: PublicAccountQuotas;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly suspendedAt: number | null;
  readonly revokedAt: number | null;
}

export interface StoredAccount extends PublicAccountView {
  readonly adminTokenSha256: string;
}

export interface PublicDeviceView {
  readonly deviceId: string;
  readonly accountId: string;
  readonly kind: DeviceKind;
  readonly displayName: string;
  readonly keyEpoch: number;
  readonly status: DeviceStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revokedAt: number | null;
}

export type StoredDevice = PublicDeviceView;

export interface PublicRouteView {
  readonly routeId: string;
  readonly accountId: string;
  readonly gatewayDeviceId: string;
  readonly mobileDeviceId: string;
  readonly label: string;
  readonly status: RouteStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number | null;
  readonly revokedAt: number | null;
}

export type StoredRoute = PublicRouteView;

export type JoinCredentialStatus = "active" | "expired" | "revoked" | "used";

export interface StoredJoinCredential {
  readonly credentialId: string;
  readonly routeId: string;
  readonly accountId: string;
  readonly role: RelayPeerRole;
  readonly deviceId: string;
  readonly tokenSha256: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly usedAt: number | null;
  readonly revokedAt: number | null;
  readonly revokedReason: CredentialRevokedReason | null;
}

export interface PublicJoinCredentialView {
  readonly credentialId: string;
  readonly routeId: string;
  readonly role: RelayPeerRole;
  readonly deviceId: string;
  readonly status: JoinCredentialStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly usedAt: number | null;
  readonly revokedAt: number | null;
  readonly revokedReason: CredentialRevokedReason | null;
}

export interface IssuedJoinCredential extends PublicJoinCredentialView {
  readonly token: string;
}

export interface EncryptedSecret {
  readonly iv: string;
  readonly ciphertext: string;
  readonly tag: string;
}

export interface StoredPushCredential {
  readonly credentialId: string;
  readonly accountId: string;
  readonly deviceId: string;
  readonly routeId: string;
  readonly platform: PushPlatform;
  readonly revision: number;
  readonly status: PushCredentialStatus;
  readonly tokenFingerprint: string;
  readonly tokenHint: string;
  readonly tokenCiphertext: EncryptedSecret;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly invalidatedAt: number | null;
  readonly invalidatedReason: PushCredentialInvalidationReason | null;
}

export interface PublicPushCredentialView {
  readonly credentialId: string;
  readonly deviceId: string;
  readonly routeId: string;
  readonly platform: PushPlatform;
  readonly revision: number;
  readonly status: PushCredentialStatus;
  readonly tokenFingerprint: string;
  readonly tokenHint: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly invalidatedAt: number | null;
  readonly invalidatedReason: PushCredentialInvalidationReason | null;
}

export interface ResolvedPushCredential {
  readonly token: string;
  readonly routeId: string;
  readonly revision: number;
}

export type AuditActor = "account" | "ops" | "relay" | "system";
export type AuditResult = "denied" | "failure" | "success";
export type AuditAction =
  | "account_created"
  | "account_resumed"
  | "account_revoked"
  | "account_suspended"
  | "account_token_rotated"
  | "credential_issued"
  | "credential_revoked"
  | "credential_rotated"
  | "device_key_epoch_rotated"
  | "device_registered"
  | "device_revoked"
  | "ops_admin_access"
  | "push_credential_invalidated"
  | "push_credential_registered"
  | "push_credential_rotated"
  | "retention_run"
  | "route_registered"
  | "route_revoked";

export interface AuditEntry {
  readonly id: string;
  readonly timestamp: number;
  readonly accountId: string | null;
  readonly actor: AuditActor;
  readonly action: AuditAction;
  readonly result: AuditResult;
  readonly resourceType: string;
  readonly resourceRef: string | null;
  readonly role: RelayPeerRole | null;
  readonly platform: PushPlatform | null;
  readonly reason: string | null;
}

export interface AccessMetadataRecord {
  readonly timestamp: number;
  readonly expiresAt: number;
  readonly ipRef: string;
  readonly accountRef: string | null;
  readonly routeRef: string | null;
  readonly role: RelayPeerRole;
  readonly outcome: "allowed" | "denied";
  readonly reason: JoinDenyReason | null;
}

export interface PublicRelayStateSnapshot {
  readonly schemaVersion: typeof PUBLIC_RELAY_STATE_VERSION;
  readonly exportedAt: number;
  readonly accounts: readonly StoredAccount[];
  readonly devices: readonly StoredDevice[];
  readonly routes: readonly StoredRoute[];
  readonly credentials: readonly StoredJoinCredential[];
  readonly pushCredentials: readonly StoredPushCredential[];
  readonly audit: readonly AuditEntry[];
  readonly accessMetadata: readonly AccessMetadataRecord[];
}

export interface PublicJoinDecision {
  readonly allowed: boolean;
  readonly reason?: JoinDenyReason;
  readonly retryAfterMs?: number;
}

export type PublicP2PSignalingDenyReason =
  | "invalid_request"
  | "unknown_route"
  | "route_inactive"
  | "account_inactive"
  | "device_inactive";

export type PublicP2PSignalingAuthorization =
  | {
      readonly allowed: true;
      readonly accountId: string;
      readonly routeId: string;
      readonly gatewayDeviceId: string;
      readonly mobileDeviceId: string;
      readonly gatewayKeyEpoch: number;
      readonly mobileKeyEpoch: number;
    }
  | {
      readonly allowed: false;
      readonly reason: PublicP2PSignalingDenyReason;
    };

export type PublicConnectionRevocationReason =
  | "account_revoked"
  | "account_suspended"
  | "device_key_rotated"
  | "device_revoked"
  | "route_revoked";

export interface PublicConnectionRevocation {
  readonly routeIds: readonly string[];
  readonly reason: PublicConnectionRevocationReason;
}

export interface JoinCounters {
  readonly allowed: number;
  readonly denied: Readonly<Record<JoinDenyReason, number>>;
}

export interface RetentionReport {
  readonly at: number;
  readonly prunedAudit: number;
  readonly prunedAccessMetadata: number;
  readonly prunedCredentials: number;
  readonly prunedPushCredentials: number;
  readonly prunedRoutes: number;
  readonly prunedDevices: number;
}

export interface ControlPlaneMetricsSnapshot {
  readonly generatedAt: number;
  readonly accounts: {
    readonly total: number;
    readonly active: number;
    readonly suspended: number;
    readonly revoked: number;
  };
  readonly devices: {
    readonly total: number;
    readonly active: number;
    readonly revoked: number;
  };
  readonly routes: {
    readonly total: number;
    readonly active: number;
    readonly expired: number;
    readonly revoked: number;
  };
  readonly credentials: {
    readonly total: number;
    readonly active: number;
    readonly used: number;
    readonly expired: number;
    readonly revoked: number;
  };
  readonly pushCredentials: {
    readonly total: number;
    readonly active: number;
    readonly invalid: number;
    readonly revoked: number;
  };
  readonly storage: {
    readonly auditEntries: number;
    readonly accessMetadataEntries: number;
    readonly joinIpLimiterKeys: number;
  };
  readonly joins: JoinCounters;
  readonly retention: {
    readonly runs: number;
    readonly prunedAudit: number;
    readonly prunedAccessMetadata: number;
    readonly prunedCredentials: number;
    readonly prunedPushCredentials: number;
    readonly prunedRoutes: number;
    readonly prunedDevices: number;
  };
  readonly persistenceFailures: number;
}

export interface PublicRelayControlPlaneOptions {
  readonly now?: () => number;
  readonly policy?: Partial<PublicPolicyConfig>;
  readonly retention?: Partial<PublicRetentionPolicy>;
  readonly metadataHmacKey: Uint8Array;
  readonly pushEncryptionKey?: Uint8Array;
  readonly state?: PublicRelayStateSnapshot;
  readonly onPersist?: (snapshot: PublicRelayStateSnapshot) => void;
  readonly onConnectionRevoked?: (event: PublicConnectionRevocation) => void;
}

export interface CreateAccountInput {
  readonly displayName: string;
  readonly quotas?: Partial<PublicAccountQuotas>;
}

export interface PublicAccountPage {
  readonly accounts: readonly PublicAccountView[];
  readonly nextCursor: string | null;
}

export interface RegisterDeviceInput {
  readonly deviceId?: string;
  readonly kind: DeviceKind;
  readonly displayName: string;
  readonly keyEpoch?: number;
}

export interface RegisterRouteInput {
  readonly routeId?: string;
  readonly gatewayDeviceId: string;
  readonly mobileDeviceId: string;
  readonly label?: string;
  readonly expiresAt?: number | null;
}

export interface IssueCredentialOptions {
  readonly ttlMs?: number;
}

export interface RegisterPushCredentialInput {
  readonly deviceId: string;
  readonly routeId: string;
  readonly platform: PushPlatform;
  readonly token: string;
}
