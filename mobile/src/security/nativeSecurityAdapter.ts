import {
  NativeSecurityError,
  createOpaqueKeyHandle,
  hasExactRecordSchema,
  isCanonicalHexDigest,
  type DevicePublicBundle,
  type MobileDeviceIdentityView,
  type NativeSecurityAdapter,
  type NativeSecurityErrorCode,
  type PairingEnrollmentReceipt,
  type PairingProbeResult,
  type RelayCredentialStatus,
} from './contracts';
import {
  assertNativeBridgeCompatible,
  type SovrelMobileRuntimeNativeBridge,
} from './nativeRuntimeBridge';
import { isSafeMobileGrant, isSafeMobileRoute } from '../features/connect/connectionSchema';

const DEVICE_ID = /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^mpr:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;
const ERROR_CODES = new Set<NativeSecurityErrorCode>([
  'native_security_unavailable',
  'biometric_required',
  'keystore_unavailable',
  'identity_unavailable',
  'device_identity_mismatch',
  'gateway_verification_failed',
  'enrollment_rejected',
  'relay_credential_unavailable',
  'invalid_opaque_handle',
  'ssh_key_provisioning_required',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function translateNativeError(error: unknown): NativeSecurityError {
  if (error instanceof NativeSecurityError) return error;
  const candidate =
    isRecord(error) && typeof error.code === 'string' ? error.code : '';
  return new NativeSecurityError(
    ERROR_CODES.has(candidate as NativeSecurityErrorCode)
      ? candidate as NativeSecurityErrorCode
      : 'native_security_unavailable',
  );
}

function validatePublicBundle(value: unknown, deviceId: string): DevicePublicBundle {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !== [
      'createdAt',
      'deviceId',
      'ed25519PublicKey',
      'encryptionAlgorithm',
      'keyEpoch',
      'signingAlgorithm',
      'version',
      'x25519PublicKey',
    ].join(',') ||
    value.version !== 'device-public-bundle-v1' ||
    value.deviceId !== deviceId ||
    typeof value.ed25519PublicKey !== 'string' ||
    !PUBLIC_KEY.test(value.ed25519PublicKey) ||
    typeof value.x25519PublicKey !== 'string' ||
    !PUBLIC_KEY.test(value.x25519PublicKey) ||
    value.signingAlgorithm !== 'Ed25519' ||
    value.encryptionAlgorithm !== 'X25519' ||
    typeof value.keyEpoch !== 'number' ||
    !Number.isSafeInteger(value.keyEpoch) ||
    value.keyEpoch <= 0 ||
    typeof value.createdAt !== 'number' ||
    !Number.isSafeInteger(value.createdAt) ||
    value.createdAt <= 0
  ) {
    throw new NativeSecurityError('identity_unavailable');
  }
  return Object.freeze({
    version: 'device-public-bundle-v1',
    deviceId,
    ed25519PublicKey: value.ed25519PublicKey,
    x25519PublicKey: value.x25519PublicKey,
    signingAlgorithm: 'Ed25519',
    encryptionAlgorithm: 'X25519',
    keyEpoch: value.keyEpoch,
    createdAt: value.createdAt,
  });
}

function validateIdentity(
  value: unknown,
  expectedPlatform: 'ios' | 'android',
): MobileDeviceIdentityView {
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !== [
      'biometricRequired',
      'deviceId',
      'displayLabel',
      'hardwareBacked',
      'keyFingerprint',
      'keyHandle',
      'keyProtection',
      'platform',
      'publicBundle',
    ].join(',') ||
    typeof value.deviceId !== 'string' ||
    !DEVICE_ID.test(value.deviceId) ||
    value.platform !== expectedPlatform ||
    typeof value.displayLabel !== 'string' ||
    !value.displayLabel.trim() ||
    value.displayLabel.length > 120 ||
    typeof value.keyFingerprint !== 'string' ||
    !isCanonicalHexDigest(value.keyFingerprint) ||
    !/^[0-9a-f]+$/.test(value.keyFingerprint) ||
    typeof value.hardwareBacked !== 'boolean' ||
    typeof value.biometricRequired !== 'boolean' ||
    !['hardware-backed', 'os-keychain-software', 'os-keystore-wrapped-software'].includes(
      String(value.keyProtection),
    ) ||
    value.hardwareBacked !== (value.keyProtection === 'hardware-backed') ||
    !isRecord(value.keyHandle) ||
    Object.keys(value.keyHandle).sort().join(',') !== 'id,kind' ||
    value.keyHandle.kind !== 'opaque-key-handle' ||
    typeof value.keyHandle.id !== 'string'
  ) {
    throw new NativeSecurityError('identity_unavailable');
  }
  return Object.freeze({
    deviceId: value.deviceId,
    platform: expectedPlatform,
    displayLabel: value.displayLabel,
    publicBundle: validatePublicBundle(value.publicBundle, value.deviceId),
    keyFingerprint: value.keyFingerprint,
    hardwareBacked: value.hardwareBacked,
    biometricRequired: value.biometricRequired,
    keyProtection: value.keyProtection as MobileDeviceIdentityView['keyProtection'],
    keyHandle: createOpaqueKeyHandle(value.keyHandle.id),
  });
}

function validateReceipt(value: unknown): PairingEnrollmentReceipt {
  if (
    !hasExactRecordSchema(value, [
      'requestId',
      'keyFingerprint',
      'displayLabel',
      'status',
      'transportState',
      'nonce',
      'enrollmentSignature',
      'bootstrapDigest',
      'submittedAt',
    ]) ||
    value.status !== 'pending_owner_confirmation' ||
    !['submitted', 'prepared_not_submitted'].includes(String(value.transportState)) ||
    typeof value.nonce !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(value.nonce) ||
    typeof value.enrollmentSignature !== 'string' ||
    !/^[A-Za-z0-9_-]{86}$/.test(value.enrollmentSignature) ||
    typeof value.requestId !== 'string' ||
    !REQUEST_ID.test(value.requestId) ||
    typeof value.keyFingerprint !== 'string' ||
    !isCanonicalHexDigest(value.keyFingerprint) ||
    typeof value.displayLabel !== 'string' ||
    !value.displayLabel.trim() ||
    typeof value.bootstrapDigest !== 'string' ||
    !isCanonicalHexDigest(value.bootstrapDigest) ||
    typeof value.submittedAt !== 'number' ||
    !Number.isSafeInteger(value.submittedAt) ||
    value.submittedAt <= 0
  ) {
    throw new NativeSecurityError('enrollment_rejected');
  }
  return Object.freeze({
    requestId: value.requestId,
    keyFingerprint: value.keyFingerprint,
    displayLabel: value.displayLabel,
    status: 'pending_owner_confirmation',
    transportState: value.transportState as PairingEnrollmentReceipt['transportState'],
    nonce: value.nonce,
    enrollmentSignature: value.enrollmentSignature,
    bootstrapDigest: value.bootstrapDigest,
    submittedAt: value.submittedAt,
  });
}

function validateProbe(value: unknown): PairingProbeResult {
  if (
    !hasExactRecordSchema(
      value,
      ['requestId', 'status'],
      [
        'approvedGrants',
        'approvedRoutes',
        'grantRevision',
        'capabilitySetDigest',
        'decidedAt',
      ],
    )
  ) {
    throw new NativeSecurityError('enrollment_rejected');
  }
  if (
    typeof value.requestId !== 'string' ||
    !REQUEST_ID.test(value.requestId) ||
    ![
      'pending_owner_confirmation',
      'approved',
      'denied',
      'expired',
      'burned',
      'revoked',
    ].includes(String(value.status))
  ) {
    throw new NativeSecurityError('enrollment_rejected');
  }
  const status = value.status as PairingProbeResult['status'];
  if (status !== 'approved') {
    if (!hasExactRecordSchema(value, ['requestId', 'status'])) {
      throw new NativeSecurityError('enrollment_rejected');
    }
    return Object.freeze({ requestId: value.requestId, status });
  }
  if (
    (value.approvedGrants !== undefined &&
      (!Array.isArray(value.approvedGrants) ||
        !value.approvedGrants.every(isSafeMobileGrant))) ||
    (value.approvedRoutes !== undefined &&
      (!Array.isArray(value.approvedRoutes) ||
        value.approvedRoutes.length > 4 ||
        !value.approvedRoutes.every(isSafeMobileRoute)))
  ) {
    throw new NativeSecurityError('enrollment_rejected');
  }
  // The pairing coordinator applies the full grant/route/digest subset checks.
  return Object.freeze({
    requestId: value.requestId,
    status: 'approved',
    ...(value.approvedGrants === undefined
      ? {}
      : { approvedGrants: value.approvedGrants as PairingProbeResult['approvedGrants'] }),
    ...(value.approvedRoutes === undefined
      ? {}
      : { approvedRoutes: value.approvedRoutes as PairingProbeResult['approvedRoutes'] }),
    ...(value.grantRevision === undefined
      ? {}
      : { grantRevision: value.grantRevision as PairingProbeResult['grantRevision'] }),
    ...(value.capabilitySetDigest === undefined
      ? {}
      : { capabilitySetDigest: value.capabilitySetDigest as PairingProbeResult['capabilitySetDigest'] }),
    ...(value.decidedAt === undefined
      ? {}
      : { decidedAt: value.decidedAt as PairingProbeResult['decidedAt'] }),
  });
}

function validateRelayCredentialStatus(value: unknown): RelayCredentialStatus {
  if (
    !hasExactRecordSchema(value, [
      'state',
      'epoch',
      'expiresAt',
      'recoveryEpoch',
      'recoveryExpiresAt',
    ])
  ) {
    throw new NativeSecurityError('relay_credential_unavailable');
  }
  const state = value.state;
  if (
    !['missing', 'pending', 'valid', 'recovery', 'expired'].includes(String(state)) ||
    !Number.isSafeInteger(value.epoch) ||
    (value.epoch as number) < 0 ||
    !Number.isSafeInteger(value.expiresAt) ||
    (value.expiresAt as number) < 0 ||
    !Number.isSafeInteger(value.recoveryEpoch) ||
    (value.recoveryEpoch as number) < 0 ||
    !Number.isSafeInteger(value.recoveryExpiresAt) ||
    (value.recoveryExpiresAt as number) < 0
  ) {
    throw new NativeSecurityError('relay_credential_unavailable');
  }
  if (
    (state === 'valid' || state === 'recovery') &&
    ((value.epoch as number) <= 0 || (value.expiresAt as number) <= 0)
  ) {
    throw new NativeSecurityError('relay_credential_unavailable');
  }
  return Object.freeze({
    state: state as RelayCredentialStatus['state'],
    epoch: value.epoch as number,
    expiresAt: value.expiresAt as number,
    recoveryEpoch: value.recoveryEpoch as number,
    recoveryExpiresAt: value.recoveryExpiresAt as number,
  });
}

export function createNativeSecurityAdapter(
  bridge: SovrelMobileRuntimeNativeBridge,
): NativeSecurityAdapter {
  let compatibility: Promise<void> | null = null;
  const ensureCompatible = (): Promise<void> => {
    compatibility ??= Promise.resolve()
      .then(() => bridge.getCapabilities())
      .then(assertNativeBridgeCompatible)
      .then(() => undefined)
      .catch((error) => {
        throw translateNativeError(error);
      });
    return compatibility;
  };
  const call = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      await ensureCompatible();
      return await operation();
    } catch (error) {
      throw translateNativeError(error);
    }
  };

  return {
    async getOrCreateDeviceIdentity(input) {
      const raw = await call(() => bridge.getOrCreateDeviceIdentity(input));
      return validateIdentity(raw, input.platform);
    },
    async verifyGatewayIdentity(input) {
      await call(() => bridge.verifyGatewayIdentity(input));
    },
    async beginPairingEnrollment(input) {
      const raw = await call(() => bridge.beginPairingEnrollment(input));
      return validateReceipt(raw);
    },
    async probePairing(input) {
      const raw = await call(() => bridge.probePairing(input));
      return validateProbe(raw);
    },
    async revokeDevice(input) {
      await call(() => bridge.revokeDevice(input));
    },
    async markPairingSubmitted(requestId) {
      if (!REQUEST_ID.test(requestId)) {
        throw new NativeSecurityError('enrollment_rejected');
      }
      await call(() => bridge.markPairingSubmitted(requestId));
    },
    async applyPairingDecision(input) {
      if (
        !REQUEST_ID.test(input.requestId) ||
        !isRecord(input.decision) ||
        input.decision.requestId !== input.requestId ||
        typeof input.signature !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(input.signature)
      ) {
        throw new NativeSecurityError('enrollment_rejected');
      }
      await call(() =>
        bridge.applyPairingDecision({
          requestId: input.requestId,
          decision: input.decision,
          signature: input.signature,
        }),
      );
    },
    async getRelayCredentialStatus(input) {
      if (!ROUTE_ID.test(input.routeId) || !DEVICE_ID.test(input.deviceId)) {
        throw new NativeSecurityError('relay_credential_unavailable');
      }
      const raw = await call(() => bridge.getRelayCredentialStatus(input));
      return validateRelayCredentialStatus(raw);
    },
    async applyRelayCredentialRefresh(input) {
      if (
        !ROUTE_ID.test(input.routeId) ||
        !DEVICE_ID.test(input.deviceId) ||
        !isRecord(input.decision) ||
        input.decision.routeId !== input.routeId ||
        input.decision.deviceId !== input.deviceId ||
        !Number.isSafeInteger(input.decision.epoch) ||
        (input.decision.epoch as number) <= 0 ||
        !Number.isSafeInteger(input.decision.expiresAt) ||
        (input.decision.expiresAt as number) <= 0 ||
        typeof input.signature !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(input.signature)
      ) {
        throw new NativeSecurityError('relay_credential_unavailable');
      }
      await call(() =>
        bridge.applyRelayCredentialRefresh({
          routeId: input.routeId,
          deviceId: input.deviceId,
          decision: input.decision,
          signature: input.signature,
        }),
      );
    },
  };
}
