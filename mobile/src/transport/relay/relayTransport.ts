import {
  RELAY_PATH,
  RelayWireError,
  decodeRelayAcceptedFrame,
  encodeRelayJoinFrame,
  isValidRelayRouteId,
  type RelayAcceptedFrame,
} from './relayWire';

export type RelayTransportErrorCode =
  | 'transport_offline'
  | 'join_rejected'
  | 'route_not_found'
  | 'role_occupied'
  | 'counterpart_offline'
  | 'slow_consumer'
  | 'heartbeat_timeout'
  | 'capacity_exceeded'
  | 'protocol_error'
  | 'message_too_large'
  | 'join_timeout';

export class RelayTransportError extends Error {
  readonly code: RelayTransportErrorCode;

  constructor(code: RelayTransportErrorCode) {
    super(code);
    this.name = 'RelayTransportError';
    this.code = code;
  }
}

export interface RelaySocketConnection {
  send(data: Uint8Array): void;
  close(code: number, reason: string): void;
  onMessage(listener: (data: ArrayBuffer | Uint8Array) => void): () => void;
  onClose(listener: (event: { code: number; reason: string }) => void): () => void;
}

export interface RelaySocketFactory {
  open(url: string, timeoutMs: number): Promise<RelaySocketConnection>;
}

export interface RelayDialer {
  dial(input: {
    readonly origin: string;
    readonly routeId: string;
    readonly joinCredential: Uint8Array;
    readonly joinTimeoutMs?: number;
  }): Promise<RelayChannel>;
}

export interface RelayCloseEvent {
  readonly code: number;
  readonly reason: string;
}

export interface RelayChannel {
  readonly accepted: RelayAcceptedFrame;
  send(frame: Uint8Array): Promise<void>;
  onFrame(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (event: RelayCloseEvent) => void): () => void;
  close(code?: number, reason?: string): Promise<void>;
}

const DEFAULT_JOIN_TIMEOUT_MS = 8_000;

export function relayCloseCodeToError(code: number): RelayTransportErrorCode | null {
  switch (code) {
    case 4001:
      return 'join_rejected';
    case 4002:
      return 'protocol_error';
    case 4003:
      return 'route_not_found';
    case 4004:
      return 'role_occupied';
    case 4005:
      return 'counterpart_offline';
    case 4008:
      return 'slow_consumer';
    case 4009:
      return 'heartbeat_timeout';
    case 4010:
      return 'capacity_exceeded';
    case 1009:
      return 'message_too_large';
    case 1000:
    case 1001:
    case 1011:
    case 1012:
    case 1006:
      return 'transport_offline';
    default:
      return code >= 4000 ? 'protocol_error' : 'transport_offline';
  }
}

function relayUrlFromOrigin(origin: string): string {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new RelayTransportError('protocol_error');
  }
  if (
    parsed.protocol !== 'wss:' ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    throw new RelayTransportError('protocol_error');
  }
  return `${parsed.origin}${RELAY_PATH}`;
}

function normalizeSocketFrame(data: ArrayBuffer | Uint8Array): Uint8Array {
  if (data instanceof Uint8Array) return Uint8Array.from(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  throw new RelayTransportError('protocol_error');
}

export function createRelayDialer(socketFactory: RelaySocketFactory): RelayDialer {
  return {
    async dial(input) {
      if (
        !isValidRelayRouteId(input.routeId) ||
        input.joinCredential.byteLength < 16 ||
        input.joinCredential.byteLength > 2048
      ) {
        throw new RelayTransportError('join_rejected');
      }
      const url = relayUrlFromOrigin(input.origin);
      const joinTimeoutMs = input.joinTimeoutMs ?? DEFAULT_JOIN_TIMEOUT_MS;
      let socket: RelaySocketConnection;
      try {
        socket = await socketFactory.open(url, joinTimeoutMs);
      } catch {
        input.joinCredential.fill(0);
        throw new RelayTransportError('transport_offline');
      }
      let accepted: RelayAcceptedFrame | null = null;
      let closed = false;
      let closeEvent: RelayCloseEvent | null = null;
      const frameListeners = new Set<(frame: Uint8Array) => void>();
      const closeListeners = new Set<(event: RelayCloseEvent) => void>();
      let settleAccepted: ((value: RelayAcceptedFrame) => void) | null = null;
      let rejectAccepted: ((error: Error) => void) | null = null;

      const notifyClose = (event: RelayCloseEvent): void => {
        if (closed) return;
        closed = true;
        closeEvent = event;
        rejectAccepted?.(new RelayTransportError(relayCloseCodeToError(event.code) ?? 'transport_offline'));
        for (const listener of [...closeListeners]) listener(event);
      };

      const offMessage = socket.onMessage((raw) => {
        let frame: Uint8Array;
        try {
          frame = normalizeSocketFrame(raw);
        } catch {
          rejectAccepted?.(new RelayTransportError('protocol_error'));
          socket.close(1002, 'binary_frames_only');
          return;
        }
        if (!accepted) {
          try {
            const decoded = decodeRelayAcceptedFrame(frame);
            if (decoded.role !== 'mobile') {
              throw new RelayWireError('role_invalid');
            }
            accepted = decoded;
            settleAccepted?.(decoded);
          } catch {
            rejectAccepted?.(new RelayTransportError('protocol_error'));
            socket.close(1002, 'invalid_accepted_frame');
          }
          return;
        }
        for (const listener of [...frameListeners]) listener(frame);
      });
      const offClose = socket.onClose(notifyClose);

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const acceptedPromise = new Promise<RelayAcceptedFrame>((resolve, reject) => {
          settleAccepted = resolve;
          rejectAccepted = reject;
        });
        let joinFrame: Uint8Array | null = null;
        try {
          joinFrame = encodeRelayJoinFrame('mobile', input.routeId, input.joinCredential);
          input.joinCredential.fill(0);
          socket.send(joinFrame);
        } finally {
          joinFrame?.fill(0);
          input.joinCredential.fill(0);
        }
        timer = setTimeout(() => {
          rejectAccepted?.(new RelayTransportError('join_timeout'));
          socket.close(1002, 'join_timeout');
        }, joinTimeoutMs);
        const result = await Promise.race([
          acceptedPromise,
          new Promise<never>((_, reject) => {
            rejectAccepted = reject;
          }),
        ]);
        clearTimeout(timer);
        settleAccepted = null;
        rejectAccepted = null;

        if (result.maxFrameBytes <= 0 || result.maxQueuedBytes <= 0) {
          socket.close(1002, 'invalid_server_limits');
          offMessage();
          offClose();
          throw new RelayTransportError('protocol_error');
        }

        const channel: RelayChannel = {
          accepted: result,
          async send(frame) {
            if (closed) throw new RelayTransportError('transport_offline');
            if (frame.byteLength <= 0) throw new RelayTransportError('protocol_error');
            if (frame.byteLength > result.maxFrameBytes) {
              throw new RelayTransportError('message_too_large');
            }
            socket.send(Uint8Array.from(frame));
          },
          onFrame(listener) {
            frameListeners.add(listener);
            return () => frameListeners.delete(listener);
          },
          onClose(listener) {
            closeListeners.add(listener);
            if (closeEvent) listener(closeEvent);
            return () => closeListeners.delete(listener);
          },
          async close(code = 1000, reason = 'client_close') {
            if (closed) return;
            socket.close(code, reason);
            const event = { code, reason };
            notifyClose(event);
          },
        };
        return channel;
      } catch (error) {
        if (timer) clearTimeout(timer);
        input.joinCredential.fill(0);
        offMessage();
        offClose();
        if (!closed) socket.close(1002, 'join_failed');
        if (error instanceof RelayTransportError) throw error;
        if (error instanceof RelayWireError) throw new RelayTransportError('protocol_error');
        throw new RelayTransportError('transport_offline');
      }
    },
  };
}
