import type {
  GatewayPublicBundle,
  MobileKeyProtection,
  MobileDeviceIdentityView,
  MobileGrant,
  MobilePairingBootstrap,
  MobilePlatform,
  MobileRouteDescriptor,
  OpaqueKeyHandle,
  PairingEnrollmentReceipt,
  PairingProbeResult,
  PairingRequestStatus,
  RelayCredentialStatus,
} from './contracts';
import type { SshDirectNativeRequest } from '../transport/ssh/contracts';
import type {
  NativeSshOpenResult,
  NativeSshPollResult,
  SshCredentialPublicView,
  SshAuthorizedKeyProofPayload,
  SshRouteAuthorizeInput,
  SshRoutePrepareInput,
  SshRoutesRevokeInput,
} from '../transport/ssh/nativeContracts';

export const SOVREL_NATIVE_MODULE_NAME = 'SovrelMobileSecurity';
export const SOVREL_NATIVE_CONTRACT_VERSION = 1 as const;

export interface NativeRuntimeCapabilities {
  readonly contractVersion: 1;
  readonly hardwareBacked: boolean;
  readonly biometricRequired: boolean;
  readonly keyProtection: MobileKeyProtection;
  readonly fallbackLabel: string;
  readonly secureEnrollmentStorage: true;
  readonly enrollmentTransport: 'relay-mobile-protocol-v1';
  readonly secureCredentialStorage: true;
  readonly credentialIssuance: 'native-derived';
  readonly noiseState: 'native-memory-handle';
  readonly noiseAuditStatus: string;
  readonly secureEnclaveAvailable?: boolean;
  readonly wrappingKeyHardwareBacked?: boolean;
  readonly wrappingKeySecurityLevel?: 'strongbox' | 'trusted-environment' | 'software' | 'unknown';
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
      | {
          readonly kind: 'ssh';
          readonly host: string;
          readonly port: number;
          readonly username: string;
          readonly hostKeyFingerprint: string;
          readonly mobileProtocolPort: number;
        }
      | {
          readonly kind: 'p2p';
          readonly bindingVersion: 'p2p-binding-v1';
          readonly grantRevision: number;
          readonly p2pPolicyRevision: number;
          readonly killGeneration: number;
          readonly routeGeneration: number;
          readonly p2pSessionId: string;
          readonly sessionScopeDigest: string;
          readonly offerDigest: string;
          readonly answerDigest: string;
          readonly transportProfileDigest: string;
          readonly p2pBindingDigest: string;
        };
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
  applyPairingDecision(input: {
    readonly requestId: string;
    readonly decision: Readonly<Record<string, unknown>>;
    readonly signature: string;
  }): Promise<void>;
  markPairingSubmitted(requestId: string): Promise<void>;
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
  relayOpen(input: {
    readonly origin: string;
    readonly routeId: string;
    readonly deviceId: string;
    readonly joinTimeoutMs?: number;
  }): Promise<NativeRelayOpenResult>;
  relaySend(handleId: string, frame: NativeBytePayload): Promise<void>;
  relayPoll(
    handleId: string,
    timeoutMs: number,
  ): Promise<
    | { readonly kind: 'timeout' }
    | { readonly kind: 'frame'; readonly bytes: NativeBytePayload }
    | { readonly kind: 'closed'; readonly code: number; readonly reason: string }
  >;
  relayClose(handleId: string, code: number, reason: string): Promise<void>;
  revokeDevice(input: { readonly deviceId?: string }): Promise<void>;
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
  sshRoutePrepare?(input: SshRoutePrepareInput): Promise<SshCredentialPublicView>;
  sshRouteAuthorize?(input: SshRouteAuthorizeInput): Promise<SshCredentialPublicView>;
  sshRoutesRevoke?(input: SshRoutesRevokeInput): Promise<void>;
  sshKeyExport?(input: {
    readonly routeHandle: string;
  }): Promise<SshCredentialPublicView>;
  sshKeyRotate?(input: {
    readonly routeHandle: string;
  }): Promise<SshCredentialPublicView>;
  sshKeyRevoke?(input: {
    readonly routeHandle: string;
    readonly keyHandle?: string;
  }): Promise<void>;
  signSshAuthorizedKeyMutation?(
    input: Readonly<SshAuthorizedKeyProofPayload>,
  ): Promise<{ readonly signature: string }>;
  sshOpenFixedForward?(
    request: Readonly<SshDirectNativeRequest>,
  ): Promise<NativeSshOpenResult>;
  sshPoll?(handleId: string, timeoutMs: number): Promise<NativeSshPollResult>;
  sshSend?(handleId: string, frame: NativeBytePayload): Promise<void>;
  sshClose?(handleId: string): Promise<void>;
}

export type SovrelSshRuntimeNativeBridge = SovrelMobileRuntimeNativeBridge & {
  readonly sshRoutePrepare: (
    input: SshRoutePrepareInput,
  ) => Promise<SshCredentialPublicView>;
  readonly sshRouteAuthorize: (
    input: SshRouteAuthorizeInput,
  ) => Promise<SshCredentialPublicView>;
  readonly sshRoutesRevoke: (input: SshRoutesRevokeInput) => Promise<void>;
  readonly sshKeyExport: (input: {
    readonly routeHandle: string;
  }) => Promise<SshCredentialPublicView>;
  readonly sshKeyRotate: (input: {
    readonly routeHandle: string;
  }) => Promise<SshCredentialPublicView>;
  readonly sshKeyRevoke: (input: {
    readonly routeHandle: string;
    readonly keyHandle?: string;
  }) => Promise<void>;
  readonly sshOpenFixedForward: (
    request: Readonly<SshDirectNativeRequest>,
  ) => Promise<NativeSshOpenResult>;
  readonly sshPoll: (
    handleId: string,
    timeoutMs: number,
  ) => Promise<NativeSshPollResult>;
  readonly sshSend: (handleId: string, frame: NativeBytePayload) => Promise<void>;
  readonly sshClose: (handleId: string) => Promise<void>;
};

export function isSshRuntimeNativeBridge(
  value: SovrelMobileRuntimeNativeBridge,
): value is SovrelSshRuntimeNativeBridge {
  return (
    typeof value.sshRoutePrepare === 'function' &&
    typeof value.sshRouteAuthorize === 'function' &&
    typeof value.sshRoutesRevoke === 'function' &&
    typeof value.sshKeyExport === 'function' &&
    typeof value.sshKeyRotate === 'function' &&
    typeof value.sshKeyRevoke === 'function' &&
    typeof value.sshOpenFixedForward === 'function' &&
    typeof value.sshPoll === 'function' &&
    typeof value.sshSend === 'function' &&
    typeof value.sshClose === 'function'
  );
}

export interface NativeRelayOpenResult {
  readonly handleId: string;
  readonly connectionId: string;
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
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
  'applyPairingDecision',
  'markPairingSubmitted',
  'getRelayCredentialStatus',
  'applyRelayCredentialRefresh',
  'relayOpen',
  'relaySend',
  'relayPoll',
  'relayClose',
  'revokeDevice',
  'e2eeStartInitiator',
  'e2eeCreateInitiatorMessage',
  'e2eeAcceptResponderMessage',
  'e2eeFinishInitiator',
  'e2eeSeal',
  'e2eeOpen',
  'e2eeClose',
] as const;
const CAPABILITY_KEYS = new Set([
  'contractVersion',
  'hardwareBacked',
  'biometricRequired',
  'keyProtection',
  'fallbackLabel',
  'secureEnrollmentStorage',
  'secureCredentialStorage',
  'noiseState',
  'noiseAuditStatus',
  'secureEnclaveAvailable',
  'wrappingKeyHardwareBacked',
  'wrappingKeySecurityLevel',
  'enrollmentTransport',
  'credentialIssuance',
]);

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
    const localModule = require('../../modules/sovrel-mobile-security/src/SovrelMobileSecurity') as {
      default?: unknown;
    };
    nativeModule = localModule.default ?? localModule;
  } catch {
    try {
      const loader = require('expo-modules-core') as {
        requireOptionalNativeModule(name: string): unknown;
      };
      nativeModule = loader.requireOptionalNativeModule(SOVREL_NATIVE_MODULE_NAME);
    } catch {
      return Object.freeze({ status: 'missing', reason: 'native_module_missing' });
    }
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
  const record =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  const securityLevel = record?.wrappingKeySecurityLevel;
  const hardwareSecurityLevels = ['strongbox', 'trusted-environment'];
  if (
    record === null ||
    Object.keys(record).some((key) => !CAPABILITY_KEYS.has(key)) ||
    record.contractVersion !== SOVREL_NATIVE_CONTRACT_VERSION ||
    typeof record.hardwareBacked !== 'boolean' ||
    typeof record.biometricRequired !== 'boolean' ||
    !['hardware-backed', 'os-keychain-software', 'os-keystore-wrapped-software'].includes(
      String(record.keyProtection),
    ) ||
    record.hardwareBacked !== (record.keyProtection === 'hardware-backed') ||
    typeof record.fallbackLabel !== 'string' ||
    record.fallbackLabel.length === 0 ||
    record.secureEnrollmentStorage !== true ||
    record.secureCredentialStorage !== true ||
    record.noiseState !== 'native-memory-handle' ||
    record.enrollmentTransport !== 'relay-mobile-protocol-v1' ||
    record.credentialIssuance !== 'native-derived' ||
    (securityLevel !== undefined &&
      !['strongbox', 'trusted-environment', 'software', 'unknown'].includes(String(securityLevel))) ||
    (record.wrappingKeyHardwareBacked !== undefined &&
      typeof record.wrappingKeyHardwareBacked !== 'boolean') ||
    (record.wrappingKeyHardwareBacked === true &&
      securityLevel !== undefined &&
      !hardwareSecurityLevels.includes(String(securityLevel))) ||
    (record.wrappingKeyHardwareBacked !== undefined &&
      securityLevel !== undefined &&
      record.wrappingKeyHardwareBacked !== hardwareSecurityLevels.includes(String(securityLevel))) ||
    (record.secureEnclaveAvailable !== undefined &&
      typeof record.secureEnclaveAvailable !== 'boolean')
  ) {
    throw new Error('native_module_incompatible');
  }
  return true;
}
