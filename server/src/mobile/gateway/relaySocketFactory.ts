import WebSocket, { type ClientOptions, type RawData } from "ws";

const MAGIC = Buffer.from("SRL1", "ascii");
const ROUTE_ID = /^[A-Za-z0-9_-]{16,128}$/;
const UUID_BYTES =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface GatewayRelayAccepted {
  readonly connectionId: string;
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
}

export interface GatewayRelaySocketConnection {
  readonly accepted: GatewayRelayAccepted;
  send(frame: Uint8Array): Promise<void>;
  onMessage(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (event: { readonly code: number; readonly reason: string }) => void): () => void;
  close(code?: number, reason?: string): Promise<void>;
}

export interface GatewayRelaySocketFactory {
  open(input: {
    readonly origin: string;
    readonly routeId: string;
    readonly credential: Uint8Array;
  }): Promise<GatewayRelaySocketConnection>;
}

export interface WebSocketGatewayRelaySocketFactoryOptions {
  readonly timeoutMs?: number;
  readonly allowInsecureLoopback?: boolean;
  readonly ca?: string | Buffer;
}

export function encodeGatewayRelayJoinFrame(
  routeId: string,
  credential: Uint8Array,
): Uint8Array {
  const route = Buffer.from(routeId, "ascii");
  if (
    !ROUTE_ID.test(routeId) ||
    route.toString("ascii") !== routeId ||
    credential.byteLength < 16 ||
    credential.byteLength > 2_048
  ) {
    throw new Error("relay_join_invalid");
  }
  const header = Buffer.alloc(12);
  MAGIC.copy(header, 0);
  header[4] = 1;
  header[5] = 1;
  header[8] = route.byteLength;
  header[10] = (credential.byteLength >>> 8) & 0xff;
  header[11] = credential.byteLength & 0xff;
  return Uint8Array.from(Buffer.concat([header, route, Buffer.from(credential)]));
}

export function decodeGatewayRelayAcceptedFrame(frame: Uint8Array): GatewayRelayAccepted {
  const bytes = Buffer.from(frame);
  if (
    bytes.byteLength !== 36 ||
    !bytes.subarray(0, 4).equals(MAGIC) ||
    bytes[4] !== 2 ||
    bytes[5] !== 1 ||
    bytes[6] !== 0 ||
    bytes[7] !== 0 ||
    bytes[8] !== 0 ||
    bytes[9] !== 0 ||
    bytes[10] !== 0 ||
    bytes[11] !== 24
  ) {
    throw new Error("relay_accepted_invalid");
  }
  const hex = bytes.subarray(12, 28).toString("hex");
  const connectionId = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
  if (!UUID_BYTES.test(connectionId)) throw new Error("relay_accepted_invalid");
  const maxFrameBytes = bytes.readUInt32BE(28);
  const maxQueuedBytes = bytes.readUInt32BE(32);
  if (maxFrameBytes < 4_096 || maxQueuedBytes <= 0) {
    throw new Error("relay_accepted_invalid");
  }
  return { connectionId, maxFrameBytes, maxQueuedBytes };
}

export function createWebSocketGatewayRelaySocketFactory(
  options: WebSocketGatewayRelaySocketFactoryOptions = {},
): GatewayRelaySocketFactory {
  const timeoutMs = options.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("timeoutMs must be a positive safe integer");
  }
  return {
    async open(input) {
      const expected = relayEndpoint(input.origin, options.allowInsecureLoopback === true);
      const joinFrame = Buffer.from(encodeGatewayRelayJoinFrame(input.routeId, input.credential));
      const socket = new WebSocket(expected.toString(), {
        followRedirects: false,
        handshakeTimeout: timeoutMs,
        perMessageDeflate: false,
        maxPayload: 2 * 1024 * 1024,
        ...(options.ca ? { ca: options.ca } : {}),
      } as ClientOptions);
      const frames: Uint8Array[] = [];
      const frameWaiters = new Set<(frame: Uint8Array) => void>();
      const frameListeners = new Set<(frame: Uint8Array) => void>();
      const closeListeners = new Set<
        (event: { readonly code: number; readonly reason: string }) => void
      >();
      let closed: { readonly code: number; readonly reason: string } | null = null;
      let acceptWaiter: {
        resolve: (frame: Uint8Array) => void;
        reject: (error: Error) => void;
      } | null = null;
      const fail = (code: string): void => {
        acceptWaiter?.reject(new Error(code));
        acceptWaiter = null;
        socket.terminate();
      };
      socket.on("message", (data: RawData, isBinary: boolean) => {
        if (!isBinary) {
          fail("relay_protocol_error");
          return;
        }
        const frame = toBytes(data);
        if (acceptWaiter) {
          const waiter = acceptWaiter;
          acceptWaiter = null;
          waiter.resolve(frame);
          return;
        }
        if (frameListeners.size === 0) frames.push(frame);
        else for (const listener of [...frameListeners]) listener(Uint8Array.from(frame));
      });
      socket.on("unexpected-response", (_request, response) => {
        const statusCode = response.statusCode ?? 0;
        const code = statusCode >= 300 && statusCode < 400
          ? "relay_protocol_error"
          : "relay_transport_offline";
        response.resume();
        fail(code);
      });
      socket.on("error", () => fail("relay_transport_offline"));
      socket.on("close", (code, reason) => {
        closed = { code, reason: reason.toString("utf8").slice(0, 120) };
        acceptWaiter?.reject(new Error(closeCodeError(code)));
        acceptWaiter = null;
        for (const listener of [...closeListeners]) listener(closed);
      });
      const openTimer = setTimeout(() => {
        if (socket.readyState !== WebSocket.OPEN) fail("relay_join_timeout");
      }, timeoutMs);
      try {
        await new Promise<void>((resolve, reject) => {
          const onOpen = (): void => {
            cleanup();
            resolve();
          };
          const onError = (): void => {
            cleanup();
            reject(new Error("relay_transport_offline"));
          };
          const cleanup = (): void => {
            socket.off("open", onOpen);
            socket.off("error", onError);
          };
          socket.once("open", onOpen);
          socket.once("error", onError);
        });
        if (socket.url !== expected.toString()) {
          throw new Error("relay_origin_mismatch");
        }
        await new Promise<void>((resolve, reject) => {
          socket.send(joinFrame, { binary: true }, (error) => {
            joinFrame.fill(0);
            if (error) reject(new Error("relay_transport_offline"));
            else resolve();
          });
        });
        let acceptedFrame = frames.shift();
        if (!acceptedFrame) {
          acceptedFrame = await new Promise<Uint8Array>((resolve, reject) => {
            const timer = setTimeout(() => {
              acceptWaiter = null;
              reject(new Error("relay_join_timeout"));
            }, timeoutMs);
            acceptWaiter = {
              resolve: (frame) => {
                clearTimeout(timer);
                resolve(frame);
              },
              reject: (error) => {
                clearTimeout(timer);
                reject(error);
              },
            };
          });
        }
        const accepted = decodeGatewayRelayAcceptedFrame(acceptedFrame);
        const connection: GatewayRelaySocketConnection = {
          accepted,
          async send(frame) {
            if (closed || socket.readyState !== WebSocket.OPEN) {
              throw new Error("relay_transport_offline");
            }
            if (frame.byteLength <= 0 || frame.byteLength > accepted.maxFrameBytes) {
              throw new Error("relay_frame_invalid");
            }
            await new Promise<void>((resolve, reject) => {
              socket.send(Buffer.from(frame), { binary: true }, (error) => {
                if (error) reject(new Error("relay_transport_offline"));
                else resolve();
              });
            });
          },
          onMessage(listener) {
            frameListeners.add(listener);
            for (const frame of frames.splice(0)) listener(frame);
            return () => frameListeners.delete(listener);
          },
          onClose(listener) {
            closeListeners.add(listener);
            if (closed) listener(closed);
            return () => closeListeners.delete(listener);
          },
          async close(code = 1000, reason = "gateway_close") {
            if (closed) return;
            socket.close(code, reason.slice(0, 120));
          },
        };
        return connection;
      } catch (error) {
        joinFrame.fill(0);
        socket.terminate();
        throw error;
      } finally {
        clearTimeout(openTimer);
        input.credential.fill(0);
      }
    },
  };
}

function relayEndpoint(origin: string, allowInsecureLoopback: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error("relay_origin_invalid");
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (
    (!(parsed.protocol === "wss:" || (allowInsecureLoopback && loopback && parsed.protocol === "ws:"))) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.pathname !== "/" && parsed.pathname !== "")
  ) {
    throw new Error("relay_origin_invalid");
  }
  return new URL("/relay/v1", parsed.origin);
}

function toBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return Uint8Array.from(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (Array.isArray(data)) return Uint8Array.from(Buffer.concat(data));
  return Uint8Array.from(Buffer.from(data));
}

function closeCodeError(code: number): string {
  if (code === 4008) return "relay_slow_consumer";
  if (code === 4003) return "relay_route_not_found";
  if (code === 4001) return "relay_join_rejected";
  return "relay_transport_offline";
}
