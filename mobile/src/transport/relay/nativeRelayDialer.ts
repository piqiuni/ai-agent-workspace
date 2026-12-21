import type {
  NativeBytePayload,
  NativeRelayOpenResult,
  SovrelMobileRuntimeNativeBridge,
} from '../../security/nativeRuntimeBridge';
import {
  RelayTransportError,
  type RelayAcceptedFrame,
  type RelayChannel,
  type RelayCloseEvent,
  type RelayDialer,
  type RelayDialInput,
  type RelayTransportErrorCode,
} from './relayTransport';

const HANDLE = /^relay:v1:[A-Za-z0-9_-]{12,96}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_CODES = new Set<RelayTransportErrorCode>([
  'transport_offline',
  'join_rejected',
  'route_not_found',
  'role_occupied',
  'counterpart_offline',
  'slow_consumer',
  'heartbeat_timeout',
  'capacity_exceeded',
  'control_unavailable',
  'protocol_error',
  'message_too_large',
  'join_timeout',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

function bytesInput(value: NativeBytePayload, maximum: number): Uint8Array {
  let bytes: Uint8Array;
  if (value instanceof ArrayBuffer) {
    if (value.byteLength > maximum) throw new RelayTransportError('message_too_large');
    bytes = new Uint8Array(value.slice(0));
  } else if (ArrayBuffer.isView(value)) {
    if (value.byteLength > maximum) throw new RelayTransportError('message_too_large');
    bytes = Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  } else if (
    Array.isArray(value) &&
    value.length <= maximum &&
    value.every((entry) => Number.isSafeInteger(entry) && entry >= 0 && entry <= 255)
  ) {
    bytes = Uint8Array.from(value);
  } else {
    throw new RelayTransportError(
      Array.isArray(value) && value.length > maximum ? 'message_too_large' : 'protocol_error',
    );
  }
  return bytes;
}

function translateError(error: unknown): RelayTransportError {
  if (error instanceof RelayTransportError) return error;
  const code =
    isRecord(error) && typeof error.code === 'string' ? error.code : '';
  if (code === 'relay_credential_unavailable' || code === 'device_identity_mismatch') {
    return new RelayTransportError('join_rejected');
  }
  if (
    code === 'native_security_unavailable' ||
    code === 'keystore_unavailable' ||
    code === 'identity_unavailable'
  ) {
    return new RelayTransportError('protocol_error');
  }
  return new RelayTransportError(
    ERROR_CODES.has(code as RelayTransportErrorCode)
      ? code as RelayTransportErrorCode
      : 'transport_offline',
  );
}

function validateOpen(value: unknown): NativeRelayOpenResult {
  if (
    !exactKeys(value, ['handleId', 'connectionId', 'maxFrameBytes', 'maxQueuedBytes']) ||
    typeof value.handleId !== 'string' ||
    !HANDLE.test(value.handleId) ||
    typeof value.connectionId !== 'string' ||
    !UUID.test(value.connectionId) ||
    typeof value.maxFrameBytes !== 'number' ||
    !Number.isSafeInteger(value.maxFrameBytes) ||
    value.maxFrameBytes < 4_096 ||
    typeof value.maxQueuedBytes !== 'number' ||
    !Number.isSafeInteger(value.maxQueuedBytes) ||
    value.maxQueuedBytes <= 0
  ) {
    throw new RelayTransportError('protocol_error');
  }
  return Object.freeze({
    handleId: value.handleId,
    connectionId: value.connectionId,
    maxFrameBytes: value.maxFrameBytes,
    maxQueuedBytes: value.maxQueuedBytes,
  });
}

export function createNativeRelayDialer(
  bridge: SovrelMobileRuntimeNativeBridge,
): RelayDialer {
  return {
    async dial(input: RelayDialInput): Promise<RelayChannel> {
      if (input.signal?.aborted) {
        throw new RelayTransportError('transport_offline');
      }
      let aborted = false;
      let signalListener: (() => void) | null = null;
      let rejectAbort!: (error: RelayTransportError) => void;
      const abortPromise = input.signal
        ? new Promise<never>((_, reject) => {
            rejectAbort = reject;
            signalListener = () => {
              aborted = true;
              reject(new RelayTransportError('transport_offline'));
            };
            input.signal?.addEventListener('abort', signalListener, { once: true });
            if (input.signal?.aborted) signalListener?.();
          })
        : null;
      let opened: NativeRelayOpenResult;
      try {
        const openPromise = bridge.relayOpen({
          origin: input.origin,
          routeId: input.routeId,
          deviceId: input.deviceId ?? '',
          joinTimeoutMs: input.joinTimeoutMs ?? 8_000,
        }).then((result) => {
          const candidate = validateOpen(result);
          if (aborted) {
            void bridge.relayClose(candidate.handleId, 1011, 'dial_aborted').catch(() => {});
            return null;
          }
          return candidate;
        });
        const candidate = abortPromise
          ? await Promise.race([openPromise, abortPromise])
          : await openPromise;
        if (candidate === null) throw new RelayTransportError('transport_offline');
        opened = candidate;
      } catch (error) {
        if (input.signal && signalListener) {
          input.signal.removeEventListener('abort', signalListener);
        }
        throw translateError(error);
      }
      if (input.signal && signalListener) {
        input.signal.removeEventListener('abort', signalListener);
      }

      let closed = false;
      let closeEvent: RelayCloseEvent | null = null;
      const frameListeners = new Set<(frame: Uint8Array) => void>();
      const closeListeners = new Set<(event: RelayCloseEvent) => void>();
      const pendingFrames: Uint8Array[] = [];
      let pendingBytes = 0;
      const notifyClose = (event: RelayCloseEvent): void => {
        if (closed) return;
        closed = true;
        pendingFrames.length = 0;
        pendingBytes = 0;
        closeEvent = Object.freeze({ ...event });
        const nativeCode = event.code === 1006 ? 1011 : event.code;
        void bridge.relayClose(opened.handleId, nativeCode, event.reason).catch(() => {});
        for (const listener of [...closeListeners]) listener(closeEvent);
      };
      const poll = async (): Promise<void> => {
        while (!closed) {
          let event: unknown;
          try {
            event = await bridge.relayPoll(opened.handleId, 1_000);
          } catch {
            notifyClose({ code: 1006, reason: 'transport_offline' });
            return;
          }
          if (exactKeys(event, ['kind']) && event.kind === 'timeout') {
            await new Promise((resolve) => setTimeout(resolve, 10));
            continue;
          }
          if (
            exactKeys(event, ['kind', 'bytes']) &&
            event.kind === 'frame'
          ) {
            if (closed) return;
            let frame: Uint8Array;
            try {
              frame = bytesInput(event.bytes as NativeBytePayload, opened.maxFrameBytes);
            } catch {
              notifyClose({ code: 1002, reason: 'invalid_frame' });
              return;
            }
            if (frame.byteLength === 0) {
              notifyClose({ code: 1002, reason: 'invalid_frame' });
              return;
            }
            if (frameListeners.size === 0) {
              if (pendingBytes + frame.byteLength > opened.maxQueuedBytes) {
                notifyClose({ code: 4008, reason: 'slow_consumer' });
                return;
              }
              pendingFrames.push(frame);
              pendingBytes += frame.byteLength;
            } else {
              for (const listener of [...frameListeners]) listener(frame);
            }
            continue;
          }
          if (
            exactKeys(event, ['kind', 'code', 'reason']) &&
            event.kind === 'closed' &&
            typeof event.code === 'number' &&
            typeof event.reason === 'string'
          ) {
            notifyClose({ code: event.code, reason: event.reason });
            return;
          }
          notifyClose({ code: 1002, reason: 'invalid_native_event' });
          return;
        }
      };

      const accepted: RelayAcceptedFrame = Object.freeze({
        role: 'mobile',
        connectionId: opened.connectionId,
        maxFrameBytes: opened.maxFrameBytes,
        maxQueuedBytes: opened.maxQueuedBytes,
      });
      const channel: RelayChannel = {
        accepted,
        async send(frame) {
          if (closed) throw new RelayTransportError('transport_offline');
          if (frame.byteLength <= 0) throw new RelayTransportError('protocol_error');
          if (frame.byteLength > opened.maxFrameBytes) {
            throw new RelayTransportError('message_too_large');
          }
          try {
            await bridge.relaySend(opened.handleId, Uint8Array.from(frame));
          } catch (error) {
            notifyClose({ code: 1006, reason: 'transport_offline' });
            throw translateError(error);
          }
        },
        onFrame(listener) {
          frameListeners.add(listener);
          for (const frame of pendingFrames.splice(0)) {
            pendingBytes = Math.max(0, pendingBytes - frame.byteLength);
            if (!frameListeners.has(listener)) break;
            listener(frame);
          }
          return () => frameListeners.delete(listener);
        },
        onClose(listener) {
          closeListeners.add(listener);
          if (closeEvent) listener(closeEvent);
          return () => closeListeners.delete(listener);
        },
        async close(code = 1000, reason = 'client_close') {
          if (closed) return;
          const event = { code, reason };
          closed = true;
          closeEvent = event;
          try {
            await bridge.relayClose(opened.handleId, code, reason);
          } catch {
            // The JS handle is already closed and native close remains best effort.
          }
          for (const listener of [...closeListeners]) listener(event);
        },
      };
      void poll();
      return channel;
    },
  };
}

export function createUnavailableRelayDialer(): RelayDialer {
  return {
    async dial() {
      throw new RelayTransportError('join_rejected');
    },
  };
}
