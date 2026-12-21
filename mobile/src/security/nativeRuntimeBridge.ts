import type {
  GatewayPublicBundle,
  MobileDeviceIdentityView,
  MobileGrant,
  MobilePairingBootstrap,
  MobilePlatform,
  OpaqueKeyHandle,
  PairingEnrollmentReceipt,
  PairingProbeResult,
} from './contracts';

export const SOVREL_NATIVE_MODULE_NAME = 'SovrelMobileSecurity';
export const SOVREL_NATIVE_CONTRACT_VERSION = 1 as const;

export interface NativeRuntimeCapabilities {
  readonly contractVersion: 1;
  readonly hardwareBacked: boolean;
  readonly biometricRequired: boolean;
}

export type NativeBytePayload =
  | ArrayBuffer
  | ArrayBufferView
  | readonly number[];

export interface NativeBoundE2eeStartInput {
  readonly keyHandle: OpaqueKeyHandle;
  readonly gatewayX25519PublicKey: NativeBytePayload;
  readonly binding: {
    readonly protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s';
    readonly protocolVersion: 1;
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly gatewayKeyEpoch: number;
    readonly deviceKeyEpoch: number;
    readonly capabilitySetDigest: NativeBytePayload;
    readonly route:
      | { readonly kind: 'relay'; readonly routeId: string }
      | { readonly kind: 'ssh'; readonly hostKeyFingerprint: string };
    readonly bootstrapDigest: NativeBytePayload;
    readonly connectionNonce: NativeBytePayload;
  };
}

/**
 * Native module contract for secrets that must never enter JavaScript.
 * The module owns the device identity, enrollment/join traffic, Noise state,
 * platform key store access, and zeroization behind opaque handles.
 */
export interface SovrelMobileRuntimeNativeBridge {
  readonly contractVersion: 1;
  getCapabilities(): Promise<unknown>;
  getOrCreateDeviceIdentity(input: {
    readonly platform: MobilePlatform;
    readonly displayLabel: string;
  }): Promise<MobileDeviceIdentityView>;
  verifyGatewayIdentity(input: {
    readonly publicBundle: GatewayPublicBundle;
    readonly expectedFingerprint: string;
  }): Promise<void>;
  beginPairingEnrollment(input: {
    readonly bootstrap: MobilePairingBootstrap;
    readonly keyHandle: OpaqueKeyHandle;
    readonly requestedGrants: readonly MobileGrant[];
  }): Promise<PairingEnrollmentReceipt>;
  probePairing(input: {
    readonly bootstrap: MobilePairingBootstrap;
    readonly keyHandle: OpaqueKeyHandle;
    readonly requestId: string;
  }): Promise<PairingProbeResult>;
  issueRelayJoinCredential(input: {
    readonly routeId: string;
    readonly deviceId: string;
  }): Promise<{
    readonly routeId: string;
    readonly bytes: NativeBytePayload;
    readonly expiresAt: number;
  }>;
  e2eeStartInitiator(input: NativeBoundE2eeStartInput): Promise<string>;
  e2eeCreateInitiatorMessage(handleId: string): Promise<NativeBytePayload>;
  e2eeAcceptResponderMessage(
    handleId: string,
    responderMessage: NativeBytePayload,
  ): Promise<void>;
  e2eeFinishInitiator(
    handleId: string,
    expectedGatewayStaticPublicKey: NativeBytePayload,
  ): Promise<void>;
  e2eeSeal(handleId: string, payload: NativeBytePayload): Promise<NativeBytePayload>;
  e2eeOpen(handleId: string, ciphertext: NativeBytePayload): Promise<NativeBytePayload>;
  e2eeClose(handleId: string): Promise<void>;
}

export type NativeBridgeResolution =
  | {
    readonly status: 'available';
    readonly bridge: SovrelMobileRuntimeNativeBridge;
  }
  | {
    readonly status: 'missing';
    readonly reason: 'native_module_missing';
  }
  | {
    readonly status: 'incompatible';
    readonly reason: 'native_module_incompatible';
  };

const REQUIRED_METHODS = [
  'getCapabilities',
  'getOrCreateDeviceIdentity',
  'verifyGatewayIdentity',
  'beginPairingEnrollment',
  'probePairing',
  'issueRelayJoinCredential',
  'e2eeStartInitiator',
  'e2eeCreateInitiatorMessage',
  'e2eeAcceptResponderMessage',
  'e2eeFinishInitiator',
  'e2eeSeal',
  'e2eeOpen',
  'e2eeClose',
] as const;

function isBridgeCandidate(value: unknown): value is SovrelMobileRuntimeNativeBridge {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.contractVersion === SOVREL_NATIVE_CONTRACT_VERSION &&
    REQUIRED_METHODS.every((method) => typeof candidate[method] === 'function')
  );
}

/**
 * Resolves the native module installed in a production Development Build.
 * Expo Go does not include this custom module and therefore receives an
 * explicit missing state instead of a fake or plaintext implementation.
 */
export function resolveNativeRuntimeBridge(): NativeBridgeResolution {
  let nativeModule: unknown;
  try {
    const loader = require('expo-modules-core') as {
      requireOptionalNativeModule(name: string): unknown;
    };
    nativeModule = loader.requireOptionalNativeModule(SOVREL_NATIVE_MODULE_NAME);
  } catch {
    return Object.freeze({ status: 'missing', reason: 'native_module_missing' });
  }
  if (nativeModule === null || nativeModule === undefined) {
    return Object.freeze({ status: 'missing', reason: 'native_module_missing' });
  }
  if (!isBridgeCandidate(nativeModule)) {
    return Object.freeze({ status: 'incompatible', reason: 'native_module_incompatible' });
  }
  return Object.freeze({ status: 'available', bridge: nativeModule });
}

export function assertNativeBridgeCompatible(value: unknown): true {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    (value as Record<string, unknown>).contractVersion !== SOVREL_NATIVE_CONTRACT_VERSION ||
    typeof (value as Record<string, unknown>).hardwareBacked !== 'boolean' ||
    typeof (value as Record<string, unknown>).biometricRequired !== 'boolean'
  ) {
    throw new Error('native_module_incompatible');
  }
  return true;
}
