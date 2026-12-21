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
  type RelayJoinCredential,
} from './contracts';
import {
  assertNativeBridgeCompatible,
  type NativeBytePayload,
  type SovrelMobileRuntimeNativeBridge,
} from './nativeRuntimeBridge';
import { isSafeMobileGrant, isSafeMobileRoute } from '../features/connect/connectionSchema';

const DEVICE_ID = /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^mpr:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/;
const ERROR_CODES = new Set<NativeSecurityErrorCode>([
  'native_security_unavailable',
  'biometric_required',
  'keystore_unavailable',
  'identity_unavailable',
  'gateway_verification_failed',
  'enrollment_rejected',
  'relay_credential_unavailable',
  'invalid_opaque_handle',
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

function normalizeBytes(
  value: NativeBytePayload,
  minimum: number,
  maximum: number,
  code: NativeSecurityErrorCode,
): Uint8Array {
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) {
    bytes = new Uint8Array(value.slice(0));
  } else if (ArrayBuffer.isView(value)) {
    bytes = new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength),
    );
  } else if (
    Array.isArray(value) &&
    value.length <= maximum &&
    value.every((entry) => Number.isSafeInteger(entry) && entry >= 0 && entry <= 255)
  ) {
    bytes = Uint8Array.from(value);
  } else {
    throw new NativeSecurityError(code);
  }
  if (bytes.byteLength < minimum || bytes.byteLength > maximum) {
    bytes.fill(0);
    throw new NativeSecurityError(code);
  }
  return bytes;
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
      'bootstrapDigest',
      'submittedAt',
    ]) ||
    value.status !== 'pending_owner_confirmation' ||
    !['submitted', 'prepared_not_submitted'].includes(String(value.transportState)) ||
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
    async issueRelayJoinCredential(input): Promise<RelayJoinCredential> {
      const raw = await call(() => bridge.issueRelayJoinCredential(input));
      if (
        !hasExactRecordSchema(raw, ['routeId', 'bytes', 'expiresAt']) ||
        raw.routeId !== input.routeId ||
        typeof raw.expiresAt !== 'number' ||
        !Number.isSafeInteger(raw.expiresAt) ||
        raw.expiresAt <= 0
      ) {
        throw new NativeSecurityError('relay_credential_unavailable');
      }
      try {
        return Object.freeze({
          routeId: input.routeId,
          bytes: normalizeBytes(raw.bytes as NativeBytePayload, 16, 2_048, 'relay_credential_unavailable'),
          expiresAt: raw.expiresAt,
        });
      } catch (error) {
        throw translateNativeError(error);
      }
    },
    async revokeDevice(input) {
      await call(() => bridge.revokeDevice(input));
    },
  };
}
