import type { DevicePublicBundle } from "../../deviceTranscript.js";

export const MOBILE_GATEWAY_BUNDLE_VERSION = "gateway-public-bundle-v1" as const;
export const MOBILE_PAIRING_BOOTSTRAP_VERSION = "mobile-pairing-v1" as const;
export const MOBILE_GRANTS_VERSION = "mobile-grants-v1" as const;

export const DEFAULT_PAIRING_INTENT_TTL_MS = 10 * 60_000;
export const MAX_PAIRING_CLOCK_SKEW_MS = 5 * 60_000;
export const MAX_PAIRING_REPLAY_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_GRANTS_PER_DEVICE = 64;
export const MAX_ROUTE_DESCRIPTORS = 4;

export const MOBILE_CAPABILITIES = [
  "gateway.status.read",
  "hosts.read",
  "projects.read",
  "sessions.read",
  "transcripts.read",
  "approvals.read",
  "tasks.read",
  "models.read",
  "usage.read",
  "templates.read",
  "services.read",
  "sessions.create",
  "sessions.send",
  "sessions.interrupt",
  "approvals.decide",
  "user_input.respond",
  "tasks.cancel",
  "models.chat",
  "files.upload",
  "attachments.read",
  "services.open",
  "files.write",
  "terminal.attach",
  "worktrees.manage",
  "settings.write",
] as const;

export type MobileCapability = (typeof MOBILE_CAPABILITIES)[number];

export const MOBILE_RESOURCE_KINDS = [
  "gateway",
  "host",
  "project",
  "workspace",
  "conversation",
  "task",
  "model",
  "usage",
  "service",
  "terminal",
  "worktree",
  "settings",
] as const;

export type MobileResourceKind = (typeof MOBILE_RESOURCE_KINDS)[number];

export interface MobileResourceRef {
  kind: MobileResourceKind;
  id: string;
}

export interface MobileGrantConstraints {
  readOnly?: true;
  noShell?: true;
  expiresAt?: number;
  maxAttachmentBytes?: number;
}

export interface MobileGrant {
  capability: MobileCapability;
  resource: MobileResourceRef;
  constraints: MobileGrantConstraints;
}

export interface StoredMobileGrant extends MobileGrant {
  id: string;
  deviceId: string;
  userId: string;
  grantRevision: number;
  createdAt: number;
  revokedAt: number | null;
}

export type MobileRoute =
  | {
      kind: "ssh";
      host: string;
      port: number;
      username: string;
      hostKeyFingerprint: string;
      mobileProtocolPort: number;
    }
  | {
      kind: "relay";
      origin: string;
      routeId: string;
    };

export interface GatewayPublicBundle {
  version: typeof MOBILE_GATEWAY_BUNDLE_VERSION;
  gatewayId: string;
  ed25519PublicKey: string;
  x25519PublicKey: string;
  signingAlgorithm: "Ed25519";
  encryptionAlgorithm: "X25519";
  keyEpoch: number;
  createdAt: number;
}

export interface MobilePairingBootstrap {
  v: typeof MOBILE_PAIRING_BOOTSTRAP_VERSION;
  intentId: string;
  pairingCode: string;
  expiresAt: number;
  gateway: {
    id: string;
    displayName: string;
    keyFingerprint: string;
    publicBundle: GatewayPublicBundle;
  };
  routes: MobileRoute[];
}

export type MobilePairingIntentStatus =
  | "pending"
  | "redeemed"
  | "denied"
  | "expired"
  | "burned";

export type MobilePairingRequestStatus =
  | "pending_owner_confirmation"
  | "approved"
  | "denied"
  | "expired"
  | "burned";

export type MobileDeviceStatus = "active" | "revoked";

export interface MobilePairingIntentRecord {
  id: string;
  userId: string;
  codeHash: string;
  gatewayId: string;
  gatewayDisplayName: string;
  gatewayPublicBundle: GatewayPublicBundle;
  gatewayFingerprint: string;
  routes: MobileRoute[];
  requestedGrants: MobileGrant[];
  issuedAt: number;
  expiresAt: number;
  status: MobilePairingIntentStatus;
  redeemedAt: number | null;
  burnedAt: number | null;
}

export type MobilePairingIntentDecisionRecord = Pick<
  MobilePairingIntentRecord,
  "id" | "userId" | "gatewayId" | "expiresAt" | "status"
>;

export interface MobilePairingRequestRecord {
  id: string;
  intentId: string;
  userId: string;
  deviceId: string;
  devicePublicBundle: DevicePublicBundle;
  deviceKeyFingerprint: string;
  displayLabel: string;
  platform?: "ios" | "android";
  requestedGrants: MobileGrant[];
  transcriptHash: string;
  nonce: string;
  status: MobilePairingRequestStatus;
  submittedAt: number;
  decidedAt: number | null;
}

export interface MobileDeviceRecord {
  id: string;
  userId: string;
  publicBundle: DevicePublicBundle;
  keyFingerprint: string;
  displayLabel: string;
  status: MobileDeviceStatus;
  createdAt: number;
  revokedAt: number | null;
}

export type MobileAuditAction =
  | "pairing_intent_create"
  | "pairing_request_redeem"
  | "pairing_request_deny"
  | "pairing_request_expire"
  | "device_approve"
  | "device_revoke";

export interface MobileAuditSummary {
  grantCount?: number;
  grantSetDigest?: string;
  keyFingerprintPrefix?: string;
  gatewayId?: string;
  reason?: string;
}

export interface MobileAuditRecord {
  id: string;
  actorUserId: string;
  deviceId: string | null;
  requestId: string | null;
  action: MobileAuditAction;
  summary: MobileAuditSummary;
  result: string;
  at: number;
  operationId: string | null;
}

export type MobileIdentityErrorCode =
  | "feature_disabled"
  | "invalid_gateway_bundle"
  | "invalid_device_bundle"
  | "invalid_pairing_bootstrap"
  | "legacy_ssh_route_upgrade_required"
  | "mobile_protocol_port_conflict"
  | "ssh_direct_policy_required"
  | "ssh_key_provisioning_required"
  | "ssh_key_provisioning_failed"
  | "invalid_pairing_code"
  | "invalid_pairing_request"
  | "invalid_grant"
  | "invalid_constraints"
  | "unknown_capability"
  | "invalid_resource"
  | "pairing_intent_active"
  | "pairing_intent_not_found"
  | "pairing_intent_expired"
  | "pairing_intent_not_pending"
  | "pairing_signature_invalid"
  | "pairing_clock_invalid"
  | "pairing_replay_detected"
  | "pairing_request_not_found"
  | "pairing_request_expired"
  | "pairing_request_not_pending"
  | "pairing_scope_not_subset"
  | "resource_not_authorized"
  | "device_already_registered"
  | "device_not_found"
  | "authorization_denied"
  | "persistence_conflict";

export interface MobileIdentityError {
  code: MobileIdentityErrorCode;
  message: string;
  httpStatus: number;
  retryable: boolean;
}

export type MobileIdentityResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: MobileIdentityError };

export function identityOk<T>(value: T): MobileIdentityResult<T> {
  return { ok: true, value };
}

export function identityError<T = never>(
  code: MobileIdentityErrorCode,
  message: string,
  httpStatus: number,
  retryable = false,
): MobileIdentityResult<T> {
  return { ok: false, error: { code, message, httpStatus, retryable } };
}
