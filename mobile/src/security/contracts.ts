export type MobilePlatform = 'ios' | 'android';
export type MobileKeyProtection =
  | 'hardware-backed'
  | 'os-keychain-software'
  | 'os-keystore-wrapped-software';

export interface OpaqueKeyHandle {
  readonly kind: 'opaque-key-handle';
  readonly id: string;
}

export interface GatewayPublicBundle {
  readonly version: 'gateway-public-bundle-v1';
  readonly gatewayId: string;
  readonly ed25519PublicKey: string;
  readonly x25519PublicKey: string;
  readonly signingAlgorithm: 'Ed25519';
  readonly encryptionAlgorithm: 'X25519';
  readonly keyEpoch: number;
  readonly createdAt: number;
}

export interface DevicePublicBundle {
  readonly version: 'device-public-bundle-v1';
  readonly deviceId: string;
  readonly ed25519PublicKey: string;
  readonly x25519PublicKey: string;
  readonly signingAlgorithm: 'Ed25519';
  readonly encryptionAlgorithm: 'X25519';
  readonly keyEpoch: number;
  readonly createdAt: number;
}

export interface GatewayIdentity {
  readonly id: string;
  readonly displayName: string;
  readonly keyFingerprint: string;
  readonly publicBundle: GatewayPublicBundle;
}

export interface RelayRouteDescriptor {
  readonly kind: 'relay';
  readonly origin: string;
  readonly routeId: string;
}

export interface SshRouteDescriptor {
  readonly kind: 'ssh';
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly hostKeyFingerprint: string;
  readonly mobileProtocolPort: number;
}

export type MobileRouteDescriptor = RelayRouteDescriptor | SshRouteDescriptor;

export interface MobilePairingBootstrap {
  readonly v: 'mobile-pairing-v1';
  readonly intentId: string;
  readonly pairingCode: string;
  readonly expiresAt: number;
  readonly gateway: GatewayIdentity;
  readonly routes: readonly MobileRouteDescriptor[];
}

export const MOBILE_CAPABILITIES = [
  'gateway.status.read',
  'hosts.read',
  'projects.read',
  'sessions.read',
  'transcripts.read',
  'approvals.read',
  'tasks.read',
  'models.read',
  'usage.read',
  'templates.read',
  'services.read',
  'sessions.create',
  'sessions.send',
  'sessions.interrupt',
  'approvals.decide',
  'user_input.respond',
  'tasks.cancel',
  'models.chat',
  'files.upload',
  'attachments.read',
  'services.open',
  'files.write',
  'terminal.attach',
  'worktrees.manage',
  'settings.write',
] as const;

export type MobileCapability = (typeof MOBILE_CAPABILITIES)[number];

export const MOBILE_RESOURCE_KINDS = [
  'gateway',
  'host',
  'project',
  'workspace',
  'conversation',
  'task',
  'model',
  'usage',
  'service',
  'terminal',
  'worktree',
  'settings',
] as const;

export type MobileResourceKind = (typeof MOBILE_RESOURCE_KINDS)[number];

export interface MobileGrant {
  readonly capability: MobileCapability;
  readonly resource: {
    readonly kind: MobileResourceKind;
    readonly id: string;
  };
  readonly constraints?: Readonly<{
    readonly readOnly?: true;
    readonly noShell?: true;
    readonly expiresAt?: number;
    readonly maxAttachmentBytes?: number;
  }>;
}

export interface MobileDeviceIdentityView {
  readonly deviceId: string;
  readonly platform: MobilePlatform;
  readonly displayLabel: string;
  readonly publicBundle: DevicePublicBundle;
  readonly keyFingerprint: string;
  readonly hardwareBacked: boolean;
  readonly biometricRequired: boolean;
  readonly keyProtection: MobileKeyProtection;
  /**
   * JavaScript receives only this opaque reference. Key material and general
   * signing operations remain behind the native security adapter.
   */
  readonly keyHandle: OpaqueKeyHandle;
}

export interface PairingEnrollmentInput {
  readonly bootstrap: MobilePairingBootstrap;
  readonly keyHandle: OpaqueKeyHandle;
  readonly requestedGrants: readonly MobileGrant[];
}

export type PairingRequestStatus =
  | 'pending_owner_confirmation'
  | 'approved'
  | 'denied'
  | 'expired'
  | 'burned'
  | 'revoked';

export interface PairingEnrollmentReceipt {
  readonly requestId: string;
  readonly keyFingerprint: string;
  readonly displayLabel: string;
  readonly status: 'pending_owner_confirmation';
  readonly transportState: 'submitted' | 'prepared_not_submitted';
  readonly nonce: string;
  readonly enrollmentSignature: string;
  readonly bootstrapDigest: string;
  readonly submittedAt: number;
}

export interface PairingProbeResult {
  readonly requestId: string;
  readonly status: PairingRequestStatus;
  readonly approvedGrants?: readonly MobileGrant[];
  readonly approvedRoutes?: readonly MobileRouteDescriptor[];
  readonly grantRevision?: number;
  readonly capabilitySetDigest?: string;
  readonly decidedAt?: number;
}

export type RelayCredentialState = 'missing' | 'pending' | 'valid' | 'recovery' | 'expired';

export interface RelayCredentialStatus {
  readonly state: RelayCredentialState;
  readonly epoch: number;
  readonly expiresAt: number;
  readonly recoveryEpoch: number;
  readonly recoveryExpiresAt: number;
}

export type NativeSecurityErrorCode =
  | 'native_security_unavailable'
  | 'biometric_required'
  | 'keystore_unavailable'
  | 'identity_unavailable'
  | 'device_identity_mismatch'
  | 'gateway_verification_failed'
  | 'enrollment_rejected'
  | 'relay_credential_unavailable'
  | 'invalid_opaque_handle'
  | 'ssh_key_provisioning_required';

export class NativeSecurityError extends Error {
  readonly code: NativeSecurityErrorCode;

  constructor(code: NativeSecurityErrorCode) {
    super(code);
    this.name = 'NativeSecurityError';
    this.code = code;
  }
}

export interface NativeSecurityAdapter {
  getOrCreateDeviceIdentity(input: {
    readonly platform: MobilePlatform;
    readonly displayLabel: string;
  }): Promise<MobileDeviceIdentityView>;

  verifyGatewayIdentity(input: {
    readonly publicBundle: GatewayPublicBundle;
    readonly expectedFingerprint: string;
  }): Promise<void>;

  beginPairingEnrollment(
    input: PairingEnrollmentInput,
  ): Promise<PairingEnrollmentReceipt>;

  probePairing(input: {
    readonly bootstrap: MobilePairingBootstrap;
    readonly keyHandle: OpaqueKeyHandle;
    readonly requestId: string;
  }): Promise<PairingProbeResult>;

  revokeDevice(input: { readonly deviceId: string }): Promise<void>;
  markPairingSubmitted(requestId: string): Promise<void>;
  applyPairingDecision(input: {
    readonly requestId: string;
    readonly decision: Readonly<Record<string, unknown>>;
    readonly signature: string;
  }): Promise<void>;
  getRelayCredentialStatus(input: {
    readonly routeId: string;
    readonly deviceId: string;
  }): Promise<RelayCredentialStatus>;
  applyRelayCredentialRefresh(input: {
    readonly routeId: string;
    readonly deviceId: string;
    readonly decision: Readonly<Record<string, unknown>>;
    readonly signature: string;
  }): Promise<void>;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createOpaqueKeyHandle(id: string): OpaqueKeyHandle {
  if (
    !/^keyh:v1:[A-Za-z0-9_-]{12,96}$/.test(id) ||
    id.includes('BEGIN') ||
    id.includes('PRIVATE')
  ) {
    throw new NativeSecurityError('invalid_opaque_handle');
  }
  return Object.freeze({ kind: 'opaque-key-handle', id });
}

export function isCanonicalHexDigest(value: unknown, bytes = 32): value is string {
  if (typeof value !== 'string' || value.length !== bytes * 2) return false;
  return /^[0-9a-f]+$/i.test(value);
}

export function hexDigestToBytes(value: string): Uint8Array {
  if (!isCanonicalHexDigest(value)) {
    throw new RangeError('invalid_hex_digest');
  }
  const output = new Uint8Array(value.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

export function hasExactRecordSchema(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key)) &&
    Object.keys(value).every((key) => allowed.has(key));
}
