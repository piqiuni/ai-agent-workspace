import {
  MAX_HANDSHAKE_FRAME_BYTES,
  hexToBytes,
  type CandidateTicket,
  type P2pBindingMaterial,
} from '@sovrel/p2p-transport';
import type { OpaqueKeyHandle } from '../../security/contracts';
import type {
  NativeBoundE2eeStartInput,
  NativeBytePayload,
  SovrelMobileRuntimeNativeBridge,
} from '../../security/nativeRuntimeBridge';
import {
  P2pTransportError,
  normalizeP2pError,
  type P2pTransportErrorCode,
} from './errors';
import {
  MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES,
  MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES,
} from './limits';

const E2EE_HANDLE = /^e2ee:v1:[A-Za-z0-9_-]{12,96}$/;

export interface P2pNoiseBinding {
  readonly bindingVersion: 'p2p-binding-v1';
  readonly protocolVersion: 'mobile-protocol-v1';
  readonly transportVersion: 'p2p-transport-v1';
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: string;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
  readonly routeGeneration: number;
  readonly p2pSessionId: string;
  readonly sessionScopeDigest: string;
  readonly offerDigest: string;
  readonly answerDigest: string;
  readonly transportProfileDigest: string;
  readonly p2pBindingDigest: string;
  readonly bootstrapDigest: string;
  readonly connectionNonce: string;
}

export interface P2pNoiseSession {
  seal(payload: Uint8Array): Promise<Uint8Array>;
  open(frame: Uint8Array): Promise<Uint8Array>;
  close(): Promise<void>;
}

export type P2pNoiseHandshakeState =
  | 'started'
  | 'initiator_created'
  | 'responder_accepted'
  | 'authenticated'
  | 'failed'
  | 'closed';

export interface P2pNoiseAuthenticationResult {
  readonly state: 'authenticated';
  readonly p2pBindingDigest: string;
  readonly session: P2pNoiseSession;
}

export interface P2pNoiseHandshake {
  readonly state: P2pNoiseHandshakeState;
  createInitiatorMessage(): Promise<Uint8Array>;
  acceptResponderMessage(frame: Uint8Array): Promise<void>;
  finish(): Promise<P2pNoiseAuthenticationResult>;
  abort(): Promise<void>;
}

export interface P2pNoiseEngine {
  startInitiator(input: {
    readonly binding: P2pNoiseBinding;
  }): Promise<P2pNoiseHandshake>;
  close?(): Promise<void> | void;
}

export function createP2pNoiseBinding(
  ticket: CandidateTicket,
  material: P2pBindingMaterial,
): P2pNoiseBinding {
  if (
    material.stage !== 'final' ||
    ticket.p2pSessionId !== material.sessionScope.p2pSessionId ||
    ticket.routeGeneration !== material.sessionScope.routeGeneration
  ) {
    throw new P2pTransportError('invalid_signaling');
  }
  return Object.freeze({
    bindingVersion: 'p2p-binding-v1',
    protocolVersion: 'mobile-protocol-v1',
    transportVersion: 'p2p-transport-v1',
    gatewayId: ticket.gatewayId,
    deviceId: ticket.deviceId,
    gatewayKeyEpoch: ticket.gatewayKeyEpoch,
    deviceKeyEpoch: ticket.deviceKeyEpoch,
    grantRevision: ticket.grantRevision,
    capabilitySetDigest: ticket.capabilitySetDigest,
    p2pPolicyRevision: ticket.p2pPolicyRevision,
    killGeneration: ticket.killGeneration,
    routeGeneration: ticket.routeGeneration,
    p2pSessionId: ticket.p2pSessionId,
    sessionScopeDigest: material.sessionScopeDigest,
    offerDigest: material.offerDigest,
    answerDigest: material.answerDigest,
    transportProfileDigest: material.transportProfileDigest,
    p2pBindingDigest: material.p2pBindingDigest,
    bootstrapDigest: ticket.bootstrapDigest,
    connectionNonce: ticket.connectionNonce,
  });
}

export function nativeP2pStartInput(
  keyHandle: OpaqueKeyHandle,
  gatewayKey: Uint8Array,
  binding: P2pNoiseBinding,
): NativeBoundE2eeStartInput {
  return {
    keyHandle,
    gatewayX25519PublicKey: Uint8Array.from(gatewayKey),
    binding: {
      protocol: 'Noise_IK_25519_ChaChaPoly_BLAKE2s',
      protocolVersion: 1,
      gatewayId: binding.gatewayId,
      deviceId: binding.deviceId,
      gatewayKeyEpoch: binding.gatewayKeyEpoch,
      deviceKeyEpoch: binding.deviceKeyEpoch,
      capabilitySetDigest: hexToBytes(binding.capabilitySetDigest),
      route: {
        kind: 'p2p',
        bindingVersion: binding.bindingVersion,
        grantRevision: binding.grantRevision,
        p2pPolicyRevision: binding.p2pPolicyRevision,
        killGeneration: binding.killGeneration,
        routeGeneration: binding.routeGeneration,
        p2pSessionId: binding.p2pSessionId,
        sessionScopeDigest: binding.sessionScopeDigest,
        offerDigest: binding.offerDigest,
        answerDigest: binding.answerDigest,
        transportProfileDigest: binding.transportProfileDigest,
        p2pBindingDigest: binding.p2pBindingDigest,
      },
      bootstrapDigest: hexToBytes(binding.bootstrapDigest),
      connectionNonce: hexToBytes(binding.connectionNonce),
    },
  };
}

function copyNativeBytes(
  value: NativeBytePayload,
  minimum: number,
  maximum: number,
  fallback: P2pTransportErrorCode,
): Uint8Array {
  if (value instanceof ArrayBuffer) {
    if (value.byteLength < minimum || value.byteLength > maximum) {
      throw new P2pTransportError(fallback);
    }
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    if (value.byteLength < minimum || value.byteLength > maximum) {
      throw new P2pTransportError(fallback);
    }
    return Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (Array.isArray(value)) {
    if (
      value.length < minimum ||
      value.length > maximum ||
      !value.every((entry) => Number.isSafeInteger(entry) && entry >= 0 && entry <= 255)
    ) {
      throw new P2pTransportError(fallback);
    }
    return Uint8Array.from(value);
  }
  throw new P2pTransportError(fallback);
}

function validateHandle(value: unknown): string {
  if (typeof value !== 'string' || !E2EE_HANDLE.test(value)) {
    throw new P2pTransportError('noise_handshake_failed');
  }
  return value;
}

function translateNativeNoiseError(error: unknown): P2pTransportError {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'invalid_binding') return new P2pTransportError('noise_auth_unavailable');
  if (code === 'identity_mismatch') return new P2pTransportError('noise_handshake_failed');
  if (code === 'record_invalid') return new P2pTransportError('noise_record_invalid');
  return normalizeP2pError(error, 'noise_handshake_failed');
}

/**
 * Wraps the existing native Noise_IK bridge with a strict P2P binding route.
 * No relay/ssh route is substituted: if the native core rejects the P2P
 * binding, the adapter fails closed as noise_auth_unavailable.
 */
export function createNativeP2pNoiseAuthAdapter(input: {
  readonly bridge: SovrelMobileRuntimeNativeBridge;
  readonly keyHandle: OpaqueKeyHandle;
  readonly gatewayX25519PublicKey: NativeBytePayload;
}): P2pNoiseEngine {
  if (
    typeof input?.bridge?.e2eeStartInitiator !== 'function' ||
    typeof input.bridge.e2eeCreateInitiatorMessage !== 'function' ||
    typeof input.bridge.e2eeAcceptResponderMessage !== 'function' ||
    typeof input.bridge.e2eeFinishInitiator !== 'function' ||
    typeof input.bridge.e2eeSeal !== 'function' ||
    typeof input.bridge.e2eeOpen !== 'function' ||
    typeof input.bridge.e2eeClose !== 'function' ||
    input.keyHandle?.kind !== 'opaque-key-handle' ||
    input.keyHandle.id.length < 8
  ) {
    throw new P2pTransportError('noise_auth_unavailable');
  }
  const gatewayKey = copyNativeBytes(
    input.gatewayX25519PublicKey,
    32,
    32,
    'invalid_configuration',
  );
  const bridge = input.bridge;
  const keyHandle = input.keyHandle;

  return Object.freeze({
    async startInitiator({ binding }: Readonly<{ binding: P2pNoiseBinding }>) {
      let handleId: string;
      try {
        handleId = validateHandle(
          await bridge.e2eeStartInitiator(nativeP2pStartInput(keyHandle, gatewayKey, binding)),
        );
      } catch (error) {
        throw translateNativeNoiseError(error);
      }
      let state: P2pNoiseHandshakeState = 'started';
      let closePromise: Promise<void> | null = null;
      const closeNative = (): Promise<void> => {
        if (closePromise === null) {
          try {
            closePromise = Promise.resolve(bridge.e2eeClose(handleId));
          } catch (error) {
            closePromise = Promise.reject(error);
          }
        }
        return closePromise;
      };
      const fail = async (error: unknown): Promise<never> => {
        state = 'failed';
        await closeNative().catch(() => undefined);
        throw translateNativeNoiseError(error);
      };
      const session: P2pNoiseSession = {
        async seal(payload) {
          if (state !== 'authenticated') {
            throw new P2pTransportError('noise_not_authenticated');
          }
          if (!(payload instanceof Uint8Array)) {
            throw new P2pTransportError('frame_invalid');
          }
          if (payload.byteLength > MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES) {
            throw new P2pTransportError('frame_too_large');
          }
          try {
            const raw = await bridge.e2eeSeal(handleId, Uint8Array.from(payload));
            return copyNativeBytes(
              raw,
              1,
              MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES,
              'noise_record_invalid',
            );
          } catch (error) {
            return fail(error);
          }
        },
        async open(frame) {
          if (state !== 'authenticated') {
            throw new P2pTransportError('noise_not_authenticated');
          }
          if (
            !(frame instanceof Uint8Array) ||
            frame.byteLength < 1 ||
            frame.byteLength > MOBILE_P2P_MAX_NOISE_OUTER_FRAME_BYTES
          ) {
            throw new P2pTransportError('frame_invalid');
          }
          try {
            const raw = await bridge.e2eeOpen(handleId, Uint8Array.from(frame));
            return copyNativeBytes(
              raw,
              0,
              MOBILE_P2P_MAX_APPLICATION_PAYLOAD_BYTES,
              'noise_record_invalid',
            );
          } catch (error) {
            return fail(error);
          }
        },
        async close() {
          if (state === 'closed') return;
          state = 'closed';
          await closeNative();
        },
      };
      return Object.freeze({
        get state() {
          return state;
        },
        async createInitiatorMessage(): Promise<Uint8Array> {
          if (state !== 'started') throw new P2pTransportError('noise_handshake_failed');
          try {
            const raw = await bridge.e2eeCreateInitiatorMessage(handleId);
            const frame = copyNativeBytes(
              raw,
              1,
              MAX_HANDSHAKE_FRAME_BYTES,
              'noise_handshake_failed',
            );
            state = 'initiator_created';
            return frame;
          } catch (error) {
            return fail(error);
          }
        },
        async acceptResponderMessage(frame: Uint8Array): Promise<void> {
          if (state !== 'initiator_created') {
            throw new P2pTransportError('noise_handshake_failed');
          }
          if (
            !(frame instanceof Uint8Array) ||
            frame.byteLength < 1 ||
            frame.byteLength > MAX_HANDSHAKE_FRAME_BYTES
          ) {
            throw new P2pTransportError('noise_handshake_failed');
          }
          try {
            await bridge.e2eeAcceptResponderMessage(handleId, Uint8Array.from(frame));
            state = 'responder_accepted';
          } catch (error) {
            return fail(error);
          }
        },
        async finish(): Promise<P2pNoiseAuthenticationResult> {
          if (state !== 'responder_accepted') {
            throw new P2pTransportError('noise_handshake_failed');
          }
          try {
            await bridge.e2eeFinishInitiator(handleId, Uint8Array.from(gatewayKey));
            state = 'authenticated';
            return Object.freeze({
              state: 'authenticated' as const,
              p2pBindingDigest: binding.p2pBindingDigest,
              session,
            });
          } catch (error) {
            return fail(error);
          }
        },
        async abort(): Promise<void> {
          if (state === 'closed') return;
          state = 'closed';
          await closeNative();
        },
      });
    },
  });
}
