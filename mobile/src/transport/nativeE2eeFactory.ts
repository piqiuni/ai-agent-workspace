import {
  E2eeAdapterError,
  MOBILE_E2EE_MAX_APPLICATION_PAYLOAD,
  MOBILE_E2EE_MAX_OUTER_FRAME_BYTES,
  type E2eeChannelBinding,
  type E2eeAdapterErrorCode,
  type MobileE2eeFactory,
  type MobileE2eeHandshake,
  type SecureChannel,
} from './e2eeContracts';
import type {
  NativeBoundE2eeStartInput,
  NativeBytePayload,
  SovrelMobileRuntimeNativeBridge,
} from '../security/nativeRuntimeBridge';

const E2EE_HANDLE = /^e2ee:v1:[A-Za-z0-9_-]{12,96}$/;
export const MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES = MOBILE_E2EE_MAX_OUTER_FRAME_BYTES;
export const MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD =
  MOBILE_E2EE_MAX_APPLICATION_PAYLOAD;
const MAX_NOISE_FRAME_BYTES = MOBILE_E2EE_MAX_NATIVE_FRAME_BYTES;
const E2EE_ERROR_CODES = new Set<E2eeAdapterErrorCode>([
  'native_e2ee_unavailable',
  'invalid_binding',
  'handshake_failed',
  'identity_mismatch',
  'record_invalid',
  'session_closed',
]);

function translateError(error: unknown, fallback: E2eeAdapterErrorCode): E2eeAdapterError {
  if (error instanceof E2eeAdapterError) return error;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : null;
  return new E2eeAdapterError(
    typeof code === 'string' && E2EE_ERROR_CODES.has(code as E2eeAdapterErrorCode)
      ? code as E2eeAdapterErrorCode
      : fallback,
  );
}

function copyNativeBytes(
  value: NativeBytePayload,
  minimum: number,
  maximum: number,
  fallback: E2eeAdapterErrorCode,
): Uint8Array {
  try {
    let bytes: Uint8Array | null = null;
    if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    }
    if (ArrayBuffer.isView(value)) {
      bytes = Uint8Array.from(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      );
    }
    if (
      Array.isArray(value) &&
      value.length <= maximum &&
      value.every((entry) => Number.isSafeInteger(entry) && entry >= 0 && entry <= 255)
    ) {
      const bytes = Uint8Array.from(value);
      if (bytes.byteLength < minimum || bytes.byteLength > maximum) {
        throw new E2eeAdapterError(fallback);
      }
      return bytes;
    }
    if (bytes) {
      if (bytes.byteLength < minimum || bytes.byteLength > maximum) {
        bytes.fill(0);
        throw new E2eeAdapterError(fallback);
      }
      return bytes;
    }
  } catch (error) {
    if (error instanceof E2eeAdapterError) throw error;
  }
  throw new E2eeAdapterError(fallback);
}

function validateHandle(value: unknown): string {
  if (typeof value !== 'string' || !E2EE_HANDLE.test(value)) {
    throw new E2eeAdapterError('handshake_failed');
  }
  return value;
}

function bridgeBinding(binding: E2eeChannelBinding): NativeBoundE2eeStartInput['binding'] {
  if (
    binding.protocol !== 'Noise_IK_25519_ChaChaPoly_BLAKE2s' ||
    binding.protocolVersion !== 1 ||
    binding.capabilitySetDigest.byteLength !== 32 ||
    binding.bootstrapDigest.byteLength !== 32 ||
    binding.connectionNonce.byteLength !== 32
  ) {
    throw new E2eeAdapterError('invalid_binding');
  }
  return {
    protocol: binding.protocol,
    protocolVersion: 1,
    gatewayId: binding.gatewayId,
    deviceId: binding.deviceId,
    gatewayKeyEpoch: binding.gatewayKeyEpoch,
    deviceKeyEpoch: binding.deviceKeyEpoch,
    capabilitySetDigest: Uint8Array.from(binding.capabilitySetDigest),
    route: binding.route,
    bootstrapDigest: Uint8Array.from(binding.bootstrapDigest),
    connectionNonce: Uint8Array.from(binding.connectionNonce),
  };
}

export function createNativeE2eeFactory(
  bridge: SovrelMobileRuntimeNativeBridge,
): MobileE2eeFactory {
  return {
    async startInitiator(input): Promise<MobileE2eeHandshake> {
      let handleId: string;
      const publicKey = Uint8Array.from(input.gatewayX25519PublicKey);
      if (publicKey.byteLength !== 32) throw new E2eeAdapterError('invalid_binding');
      try {
        handleId = validateHandle(
          await bridge.e2eeStartInitiator({
            keyHandle: input.keyHandle,
            gatewayX25519PublicKey: publicKey,
            binding: bridgeBinding(input.binding),
          }),
        );
      } catch (error) {
        throw translateError(error, 'handshake_failed');
      }

      let active = true;
      const invoke = async <T>(operation: () => Promise<T>): Promise<T> => {
        if (!active) throw new E2eeAdapterError('session_closed');
        try {
          return await operation();
        } catch (error) {
          active = false;
          throw translateError(error, 'handshake_failed');
        }
      };
      const abort = async (): Promise<void> => {
        if (!active) return;
        active = false;
        try {
          await bridge.e2eeClose(handleId);
        } catch {
          // Native close is best effort after the JS handle is permanently retired.
        }
      };

      return {
        async createInitiatorMessage() {
          const raw = await invoke(() => bridge.e2eeCreateInitiatorMessage(handleId));
          return copyNativeBytes(raw, 1, MAX_NOISE_FRAME_BYTES, 'handshake_failed');
        },
        async acceptResponderMessage(frame) {
          const copy = Uint8Array.from(frame);
          if (copy.byteLength < 1 || copy.byteLength > MAX_NOISE_FRAME_BYTES) {
            await abort();
            throw new E2eeAdapterError('handshake_failed');
          }
          await invoke(() => bridge.e2eeAcceptResponderMessage(handleId, copy));
        },
        async finish(expectedGatewayStaticPublicKey): Promise<SecureChannel> {
          const expected = Uint8Array.from(expectedGatewayStaticPublicKey);
          if (expected.byteLength !== 32) {
            await abort();
            throw new E2eeAdapterError('identity_mismatch');
          }
          await invoke(() => bridge.e2eeFinishInitiator(handleId, expected));
          active = false;
          let sendSequence = 0;
          let receiveSequence = 0;
          let closed = false;
          const channel: SecureChannel = {
            get sendSequence() {
              return sendSequence;
            },
            get receiveSequence() {
              return receiveSequence;
            },
            async seal(payload) {
              if (closed) throw new E2eeAdapterError('session_closed');
              const copy = Uint8Array.from(payload);
              if (copy.byteLength > MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD) {
                throw new E2eeAdapterError('record_invalid');
              }
              try {
                const raw = await bridge.e2eeSeal(handleId, copy);
                const output = copyNativeBytes(
                  raw,
                  1,
                  MAX_NOISE_FRAME_BYTES,
                  'record_invalid',
                );
                sendSequence += 1;
                return output;
              } catch (error) {
                closed = true;
                try {
                  await bridge.e2eeClose(handleId);
                } catch {
                  // Session is already closed from the caller's perspective.
                }
                throw translateError(error, 'record_invalid');
              } finally {
                copy.fill(0);
              }
            },
            async open(frame) {
              if (closed) throw new E2eeAdapterError('session_closed');
              const copy = Uint8Array.from(frame);
              if (copy.byteLength < 1 || copy.byteLength > MAX_NOISE_FRAME_BYTES) {
                closed = true;
                throw new E2eeAdapterError('record_invalid');
              }
              try {
                const raw = await bridge.e2eeOpen(handleId, copy);
                const output = copyNativeBytes(
                  raw,
                  0,
                  MOBILE_E2EE_EFFECTIVE_MAX_APPLICATION_PAYLOAD,
                  'record_invalid',
                );
                receiveSequence += 1;
                return output;
              } catch (error) {
                closed = true;
                try {
                  await bridge.e2eeClose(handleId);
                } catch {
                  // A failed authenticated record permanently retires the session.
                }
                throw translateError(error, 'record_invalid');
              }
            },
            async close() {
              if (closed) return;
              closed = true;
              active = false;
              try {
                await bridge.e2eeClose(handleId);
              } catch {
                // No key material is retained in JavaScript; native cleanup is best effort.
              }
            },
          };
          return channel;
        },
        abort,
      };
    },
  };
}
