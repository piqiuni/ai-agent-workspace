import {
  RelayTransportError,
  type RelaySocketConnection,
  type RelaySocketFactory,
} from './relayTransport';

interface WebSocketEventLike {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
}

interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  send(data: ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: 'open' | 'message' | 'close' | 'error',
    listener: (event: WebSocketEventLike) => void,
  ): void;
}

type WebSocketConstructor = new (url: string) => WebSocketLike;

function webSocketConstructor(): WebSocketConstructor {
  const candidate = (globalThis as unknown as { WebSocket?: WebSocketConstructor }).WebSocket;
  if (!candidate) throw new RelayTransportError('transport_offline');
  return candidate;
}

function binaryPayload(data: unknown): ArrayBuffer | Uint8Array | null {
  if (data instanceof ArrayBuffer) return data;
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export function createWebSocketRelaySocketFactory(): RelaySocketFactory {
  return {
    async open(url, timeoutMs) {
      const WebSocketImpl = webSocketConstructor();
      const socket = new WebSocketImpl(url);
      socket.binaryType = 'arraybuffer';
      const messageListeners = new Set<(data: ArrayBuffer | Uint8Array) => void>();
      const closeListeners = new Set<(event: { code: number; reason: string }) => void>();
      let opened = false;
      let closed = false;

      const connection: RelaySocketConnection = {
        send(data) {
          if (!opened || closed) throw new RelayTransportError('transport_offline');
          const copy = Uint8Array.from(data);
          socket.send(copy.buffer as ArrayBuffer);
        },
        close(code = 1000, reason = 'client_close') {
          if (closed || socket.readyState >= 2) return;
          socket.close(code, reason);
        },
        onMessage(listener) {
          messageListeners.add(listener);
          return () => messageListeners.delete(listener);
        },
        onClose(listener) {
          closeListeners.add(listener);
          return () => closeListeners.delete(listener);
        },
      };

      return new Promise<RelaySocketConnection>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          socket.close(1002, 'connect_timeout');
          reject(new RelayTransportError('transport_offline'));
        }, timeoutMs);
        socket.addEventListener('open', () => {
          if (settled) return;
          settled = true;
          opened = true;
          clearTimeout(timer);
          resolve(connection);
        });
        socket.addEventListener('message', (event) => {
          const payload = binaryPayload(event.data);
          if (!payload) {
            socket.close(1002, 'binary_frames_only');
            return;
          }
          for (const listener of [...messageListeners]) listener(payload);
        });
        socket.addEventListener('close', (event) => {
          closed = true;
          const detail = {
            code: typeof event.code === 'number' ? event.code : 1006,
            reason: typeof event.reason === 'string' ? event.reason.slice(0, 120) : '',
          };
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new RelayTransportError('transport_offline'));
            return;
          }
          for (const listener of [...closeListeners]) listener(detail);
        });
        socket.addEventListener('error', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.close();
          reject(new RelayTransportError('transport_offline'));
        });
      });
    },
  };
}
