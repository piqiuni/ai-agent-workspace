import { randomUUID } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type IncomingHttpHeaders,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
} from "node:https";
import type { Duplex } from "node:stream";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { RelayJoinAuthorizer, RelayJoinDecision } from "./authorizer.js";
import {
  BoundedWebSocketPeer,
  type RelayPeerLimits,
} from "./peer.js";
import type { P2PSignalingAuditSink } from "./p2p/audit.js";
import { looksLikeRelayP2PSignalingFrame } from "./p2p/channelFrame.js";
import { P2P_SIGNALING_MAX_FRAME_BYTES } from "./p2p/constants.js";
import type { RelayP2PSignalingLimits } from "./p2p/relayQuota.js";
import {
  RelayP2PSignalingBridge,
  type RelayP2PSignalingDelivery,
} from "./p2p/relayBridge.js";
import {
  decodeJoinFrame,
  encodeAcceptedFrame,
  newConnectionId,
  RELAY_ACCEPTED_FRAME_BYTES,
  RELAY_CONTROL_HEADER_BYTES,
  RELAY_MAX_CONTROL_BYTES,
  RELAY_PATH,
  RelayProtocolError,
  type RelayPeerRole,
} from "./protocol.js";
import {
  RelayCloseCode,
  RelayRouter,
  type RelayRouterStats,
} from "./router.js";

export interface RelayServerLimits extends RelayPeerLimits {
  readonly maxRoutes: number;
  readonly maxConnections: number;
  readonly handshakeTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
}

export const DEFAULT_RELAY_LIMITS: RelayServerLimits = Object.freeze({
  maxFrameBytes: 1024 * 1024,
  maxQueuedBytes: 8 * 1024 * 1024,
  maxQueuedFrames: 64,
  maxRoutes: 10_000,
  maxConnections: 20_000,
  handshakeTimeoutMs: 5_000,
  heartbeatIntervalMs: 30_000,
});

export interface RelayTlsOptions {
  readonly cert: string | Buffer;
  readonly key: string | Buffer;
}

export interface RelayServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly tls?: RelayTlsOptions;
  /**
   * Plain ws:// is intentionally limited to explicit isolated loopback tests.
   */
  readonly allowInsecureLoopback?: boolean;
  readonly authorizer: RelayJoinAuthorizer;
  readonly ready?: () => boolean | Promise<boolean>;
  readonly limits?: Partial<RelayServerLimits>;
  readonly resolveClientAddress?: (
    socketRemoteAddress: string | null,
    headers: IncomingHttpHeaders,
  ) => string | null;
  readonly now?: () => number;
  readonly p2pSignaling?: {
    readonly enabled?: boolean;
    readonly limits?: Partial<RelayP2PSignalingLimits>;
    readonly onAudit?: P2PSignalingAuditSink;
  };
}

export interface RelayListenInfo {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly url: string;
}

export interface RelayServerStats extends RelayRouterStats {
  readonly acceptingConnections: boolean;
  readonly authenticatedPeers: number;
  readonly forwardedFrames: number;
  readonly forwardedBytes: number;
  readonly rejectedJoins: number;
  readonly counterpartDisconnects: number;
  readonly slowConsumerDisconnects: number;
  readonly heartbeatTimeouts: number;
  readonly p2pSignalingFrames: number;
  readonly p2pSignalingBytes: number;
  readonly p2pSignalingRejected: number;
}

interface ConnectionState {
  readonly ws: WebSocket;
  readonly peer: BoundedWebSocketPeer;
  readonly remoteAddress: string | null;
  role: RelayPeerRole | null;
  routeId: string | null;
  attached: boolean;
  authenticating: boolean;
  closed: boolean;
  alive: boolean;
  handshakeTimer: NodeJS.Timeout | null;
  revocationTimer: NodeJS.Timeout | null;
}

export class RelayConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayConfigurationError";
  }
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data.map((entry) => Buffer.from(entry)));
  return Buffer.from(data);
}

function closeReason(code: number): string {
  switch (code) {
    case RelayCloseCode.JoinRejected:
      return "join_rejected";
    case RelayCloseCode.RouteAlreadyExists:
      return "route_already_exists";
    case RelayCloseCode.RouteNotFound:
      return "route_not_found";
    case RelayCloseCode.RoleAlreadyAttached:
      return "role_already_attached";
    case RelayCloseCode.CounterpartOffline:
      return "counterpart_offline";
    case RelayCloseCode.SlowConsumer:
      return "slow_consumer";
    case RelayCloseCode.HeartbeatTimeout:
      return "heartbeat_timeout";
    case RelayCloseCode.CapacityExceeded:
      return "capacity_exceeded";
    case RelayCloseCode.ControlUnavailable:
      return "control_unavailable";
    case RelayCloseCode.AccessRevoked:
      return "access_revoked";
    default:
      return "relay_error";
  }
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  const body = `${status} ${reason}`;
  try {
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\n` +
        "Connection: close\r\n" +
        "Content-Type: text/plain\r\n" +
        "Cache-Control: no-store\r\n" +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  } catch {
    /* peer may already be gone */
  }
  socket.destroy();
}

function validateLimits(input: Partial<RelayServerLimits>): RelayServerLimits {
  const merged = { ...DEFAULT_RELAY_LIMITS, ...input };
  const positiveIntegers: Array<keyof RelayServerLimits> = [
    "maxFrameBytes",
    "maxQueuedBytes",
    "maxQueuedFrames",
    "maxRoutes",
    "maxConnections",
    "handshakeTimeoutMs",
    "heartbeatIntervalMs",
  ];
  for (const key of positiveIntegers) {
    if (!Number.isSafeInteger(merged[key]) || merged[key] < 1) {
      throw new RelayConfigurationError(`${key} must be a positive integer`);
    }
  }
  if (
    merged.maxFrameBytes > 16 * 1024 * 1024 ||
    merged.maxQueuedBytes > 256 * 1024 * 1024 ||
    merged.maxRoutes > 100_000 ||
    merged.maxConnections > 100_000
  ) {
    throw new RelayConfigurationError("relay limit exceeds hard safety ceiling");
  }
  if (merged.maxFrameBytes < Math.max(RELAY_MAX_CONTROL_BYTES, RELAY_ACCEPTED_FRAME_BYTES)) {
    throw new RelayConfigurationError(
      `maxFrameBytes must be at least ${Math.max(RELAY_MAX_CONTROL_BYTES, RELAY_ACCEPTED_FRAME_BYTES)}`,
    );
  }
  return Object.freeze(merged);
}

/**
 * Independent WSS data plane. It performs only the minimal outer handshake,
 * enforces bounds, and forwards opaque binary frames to the paired role.
 */
export class RelayServer {
  readonly #host: string;
  readonly #port: number;
  readonly #tls: RelayTlsOptions | undefined;
  readonly #authorizer: RelayJoinAuthorizer;
  readonly #readyCheck: (() => boolean | Promise<boolean>) | undefined;
  readonly #limits: RelayServerLimits;
  readonly #resolveClientAddress: NonNullable<RelayServerOptions["resolveClientAddress"]>;
  readonly #p2pSignalingBridge: RelayP2PSignalingBridge;
  readonly #router: RelayRouter;
  readonly #connections = new Map<string, ConnectionState>();
  readonly #wss: WebSocketServer;
  readonly #server: HttpServer | HttpsServer;
  #accepting = false;
  #started = false;
  #heartbeatTimer: NodeJS.Timeout | null = null;
  #forwardedFrames = 0;
  #forwardedBytes = 0;
  #rejectedJoins = 0;
  #counterpartDisconnects = 0;
  #slowConsumerDisconnects = 0;
  #heartbeatTimeouts = 0;

  constructor(options: RelayServerOptions) {
    this.#host = options.host ?? "127.0.0.1";
    this.#port = options.port ?? 0;
    this.#tls = options.tls;
    this.#authorizer = options.authorizer;
    this.#readyCheck = options.ready;
    this.#limits = validateLimits(options.limits ?? {});
    this.#resolveClientAddress =
      options.resolveClientAddress ?? ((remoteAddress) => remoteAddress);
    this.#p2pSignalingBridge = new RelayP2PSignalingBridge({
      ...(options.p2pSignaling?.enabled === undefined
        ? {}
        : { enabled: options.p2pSignaling.enabled }),
      ...(options.p2pSignaling?.limits === undefined
        ? {}
        : { limits: options.p2pSignaling.limits }),
      ...(options.p2pSignaling?.onAudit === undefined
        ? {}
        : { audit: options.p2pSignaling.onAudit }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.#router = new RelayRouter({ maxRoutes: this.#limits.maxRoutes });

    if (!Number.isSafeInteger(this.#port) || this.#port < 0 || this.#port > 65_535) {
      throw new RelayConfigurationError("port must be an integer from 0 to 65535");
    }
    if (!this.#tls && (!options.allowInsecureLoopback || !isLoopbackHost(this.#host))) {
      throw new RelayConfigurationError(
        "Relay requires TLS; insecure ws:// is allowed only with allowInsecureLoopback on a loopback host",
      );
    }
    if (typeof this.#authorizer !== "function") {
      throw new RelayConfigurationError("authorizer hook is required");
    }

    const requestHandler = (request: IncomingMessage, response: ServerResponse): void => {
      void this.#handleHttpRequest(request, response);
    };
    this.#server = this.#tls
      ? createHttpsServer(
          { cert: this.#tls.cert, key: this.#tls.key, minVersion: "TLSv1.2" },
          requestHandler,
        )
      : createHttpServer(requestHandler);
    this.#wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload: this.#p2pSignalingBridge.enabled
        ? Math.max(this.#limits.maxFrameBytes, P2P_SIGNALING_MAX_FRAME_BYTES)
        : this.#limits.maxFrameBytes,
    });
    this.#server.on("upgrade", (request, socket, head) => {
      this.#handleUpgrade(request, socket, head);
    });
  }

  get limits(): RelayServerLimits {
    return this.#limits;
  }

  async start(): Promise<RelayListenInfo> {
    if (this.#started) throw new RelayConfigurationError("relay server already started");
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.#server.off("error", onError);
        resolve();
      };
      this.#server.once("error", onError);
      this.#server.once("listening", onListening);
      this.#server.listen(this.#port, this.#host);
    });
    this.#started = true;
    this.#accepting = true;
    this.#heartbeatTimer = setInterval(
      () => this.#heartbeatSweep(),
      this.#limits.heartbeatIntervalMs,
    );
    this.#heartbeatTimer.unref();
    const address = this.#server.address();
    if (!address || typeof address === "string") {
      throw new RelayConfigurationError("relay server did not expose a TCP address");
    }
    const concrete = address as AddressInfo;
    const secure = Boolean(this.#tls);
    return {
      host: concrete.address,
      port: concrete.port,
      secure,
      url: `${secure ? "wss" : "ws"}://${this.#formatHost(concrete.address)}:${concrete.port}${RELAY_PATH}`,
    };
  }

  async close(): Promise<void> {
    if (!this.#started) return;
    this.#accepting = false;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    for (const connection of this.#connections.values()) {
      if (connection.handshakeTimer) clearTimeout(connection.handshakeTimer);
      connection.peer.terminate();
    }
    this.#connections.clear();
    await new Promise<void>((resolve) => this.#wss.close(() => resolve()));
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    });
    this.#started = false;
  }

  stats(): RelayServerStats {
    const signaling = this.#p2pSignalingBridge.stats();
    return {
      ...this.#router.stats(),
      acceptingConnections: this.#accepting,
      authenticatedPeers: [...this.#connections.values()].filter((item) => item.attached).length,
      forwardedFrames: this.#forwardedFrames,
      forwardedBytes: this.#forwardedBytes,
      rejectedJoins: this.#rejectedJoins,
      counterpartDisconnects: this.#counterpartDisconnects,
      slowConsumerDisconnects: this.#slowConsumerDisconnects,
      heartbeatTimeouts: this.#heartbeatTimeouts,
      p2pSignalingFrames: signaling.frames,
      p2pSignalingBytes: signaling.bytes,
      p2pSignalingRejected: signaling.rejected,
    };
  }

  /**
   * Closes both roles and any authenticating join for the affected routes.
   * Peers that ignore the close handshake are terminated within a bounded
   * grace period. Repeated calls are safe and return zero once detached.
   */
  disconnectRoutes(
    routeIds: readonly string[],
    reason:
      | "account_revoked"
      | "account_suspended"
      | "device_key_rotated"
      | "device_revoked"
      | "route_revoked",
  ): number {
    const revoked = new Set(routeIds);
    if (revoked.size === 0) return 0;
    let closed = 0;
    for (const connection of this.#connections.values()) {
      if (
        connection.closed ||
        connection.revocationTimer !== null ||
        connection.routeId === null ||
        !revoked.has(connection.routeId)
      ) {
        continue;
      }
      closed += 1;
      connection.peer.close(RelayCloseCode.AccessRevoked, reason);
      connection.revocationTimer = setTimeout(() => {
        if (!connection.closed) connection.peer.terminate();
      }, Math.min(this.#limits.handshakeTimeoutMs, 1_000));
      connection.revocationTimer.unref();
    }
    return closed;
  }

  async #handleHttpRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    const method = request.method ?? "";
    let pathname = "";
    try {
      pathname = new URL(request.url ?? "/", "http://relay.invalid").pathname;
    } catch {
      pathname = "";
    }
    if (method === "GET" && pathname === "/healthz") {
      response.statusCode = this.#accepting ? 200 : 503;
      response.end(JSON.stringify({ status: this.#accepting ? "ok" : "stopping" }));
      return;
    }
    if (method === "GET" && pathname === "/readyz") {
      let ready = this.#accepting;
      if (ready && this.#readyCheck) {
        try {
          ready = await this.#readyCheck();
        } catch {
          ready = false;
        }
      }
      response.statusCode = ready ? 200 : 503;
      response.end(JSON.stringify({ ready }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not_found" }));
  }

  #handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.#accepting) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    if (this.#connections.size >= this.#limits.maxConnections) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return;
    }
    let pathname: string;
    try {
      const parsed = new URL(request.url ?? "/", "http://relay.invalid");
      if (parsed.search || request.url?.includes("?")) {
        rejectUpgrade(socket, 400, "Bad Request");
        return;
      }
      pathname = parsed.pathname;
    } catch {
      rejectUpgrade(socket, 400, "Bad Request");
      return;
    }
    if (pathname !== RELAY_PATH) {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }
    this.#wss.handleUpgrade(request, socket, head, (ws) => {
      this.#handleConnection(ws, request);
    });
  }

  #handleConnection(ws: WebSocket, request: IncomingMessage): void {
    const id = newConnectionId();
    const peer = new BoundedWebSocketPeer(id, ws, this.#limits);
    const connection: ConnectionState = {
      ws,
      peer,
      remoteAddress:
        this.#resolveClientAddress(request.socket.remoteAddress ?? null, request.headers) ??
        request.socket.remoteAddress ??
        null,
      role: null,
      routeId: null,
      attached: false,
      authenticating: false,
      closed: false,
      alive: true,
      handshakeTimer: null,
      revocationTimer: null,
    };
    this.#connections.set(id, connection);
    connection.handshakeTimer = setTimeout(() => {
      if (!connection.attached) {
        this.#rejectedJoins += 1;
        connection.peer.close(RelayCloseCode.JoinRejected, "join_timeout");
      }
    }, this.#limits.handshakeTimeoutMs);
    connection.handshakeTimer.unref();

    ws.on("pong", () => {
      connection.alive = true;
    });
    ws.on("message", (data, isBinary) => {
      connection.alive = true;
      void this.#handleMessage(connection, data, isBinary);
    });
    ws.on("close", () => {
      this.#handleClosed(connection);
    });
    ws.on("error", () => {
      connection.peer.terminate();
    });
  }

  async #handleMessage(
    connection: ConnectionState,
    raw: RawData,
    isBinary: boolean,
  ): Promise<void> {
    if (connection.closed) return;
    if (!isBinary) {
      connection.peer.close(RelayCloseCode.ProtocolError, "binary_frames_only");
      return;
    }
    const frame = rawDataToBuffer(raw);
    if (frame.byteLength === 0) {
      connection.peer.close(RelayCloseCode.ProtocolError, "empty_frame");
      return;
    }
    if (!connection.attached) {
      if (frame.byteLength > this.#limits.maxFrameBytes) {
        connection.peer.close(RelayCloseCode.MessageTooLarge, "frame_too_large");
        return;
      }
      await this.#handleJoin(connection, frame);
      return;
    }
    const signalingFrame =
      this.#p2pSignalingBridge.enabled && looksLikeRelayP2PSignalingFrame(frame);
    if (!signalingFrame && frame.byteLength > this.#limits.maxFrameBytes) {
      connection.peer.close(RelayCloseCode.MessageTooLarge, "frame_too_large");
      return;
    }
    const signaling = this.#p2pSignalingBridge.handle(
      frame,
      connection.role,
      connection.routeId,
      () => this.#deliverP2PSignaling(connection, frame),
    );
    if (signaling.kind === "handled") return;
    if (signaling.kind === "reject") {
      if (connection.peer.isOpen()) connection.peer.sendData(signaling.frame);
      return;
    }
    this.#forwardApplicationFrame(connection, frame);
  }

  async #handleJoin(connection: ConnectionState, frame: Buffer): Promise<void> {
    if (connection.authenticating) {
      connection.peer.close(RelayCloseCode.ProtocolError, "join_in_progress");
      return;
    }
    let join: ReturnType<typeof decodeJoinFrame>;
    try {
      join = decodeJoinFrame(frame);
    } catch (error) {
      const code =
        error instanceof RelayProtocolError && error.code === "control_too_large"
          ? RelayCloseCode.MessageTooLarge
          : RelayCloseCode.ProtocolError;
      connection.peer.close(code, "invalid_join_frame");
      return;
    }
    connection.routeId = join.routeId;

    connection.authenticating = true;
    let decision: RelayJoinDecision;
    let authTimer: NodeJS.Timeout | null = null;
    try {
      decision = await Promise.race([
        Promise.resolve(
          this.#authorizer({
            connectionId: connection.peer.id,
            role: join.role,
            routeId: join.routeId,
            credential: Buffer.from(join.credential),
            remoteAddress: connection.remoteAddress,
          }),
        ),
        new Promise<never>((_, reject) => {
          authTimer = setTimeout(
            () => reject(new Error("authorization_timeout")),
            this.#limits.handshakeTimeoutMs,
          );
          authTimer.unref();
        }),
      ]);
    } catch {
      decision = { allowed: false, outcome: "unavailable" };
    } finally {
      if (authTimer) clearTimeout(authTimer);
      connection.authenticating = false;
    }
    if (connection.closed || !connection.peer.isOpen()) return;
    if (!decision.allowed) {
      this.#rejectedJoins += 1;
      if (decision.outcome === "unavailable") {
        connection.peer.close(RelayCloseCode.ControlUnavailable, "control_unavailable");
      } else {
        connection.peer.close(RelayCloseCode.JoinRejected, "join_rejected");
      }
      return;
    }

    const attached = this.#router.attach(connection.peer, join.role, join.routeId);
    if (!attached.ok) {
      this.#rejectedJoins += 1;
      connection.peer.close(attached.code, closeReason(attached.code));
      return;
    }
    connection.attached = true;
    connection.role = join.role;
    if (connection.handshakeTimer) {
      clearTimeout(connection.handshakeTimer);
      connection.handshakeTimer = null;
    }
    if (connection.revocationTimer) {
      clearTimeout(connection.revocationTimer);
      connection.revocationTimer = null;
    }
    const accepted = encodeAcceptedFrame({
      role: join.role,
      connectionId: connection.peer.id,
      maxFrameBytes: this.#limits.maxFrameBytes,
      maxQueuedBytes: this.#limits.maxQueuedBytes,
    });
    if (!connection.peer.sendAccepted(accepted)) {
      this.#handleClosed(connection);
    }
  }

  #forwardApplicationFrame(connection: ConnectionState, frame: Buffer): void {
    const result = this.#router.forward(connection.peer, frame);
    if (!result.ok) {
      connection.peer.close(result.code, closeReason(result.code));
      return;
    }
    const targetConnection = this.#connections.get(result.target.id);
    if (!targetConnection) {
      connection.peer.close(RelayCloseCode.CounterpartOffline, "counterpart_offline");
      return;
    }
    const queued = targetConnection.peer.sendData(frame);
    if (queued === "queued") {
      this.#forwardedFrames += 1;
      this.#forwardedBytes += frame.byteLength;
      return;
    }
    if (queued === "slow_consumer") {
      this.#slowConsumerDisconnects += 1;
      return;
    }
    if (queued === "too_large") {
      connection.peer.close(RelayCloseCode.MessageTooLarge, "frame_too_large");
      return;
    }
    if (queued === "invalid") {
      connection.peer.close(RelayCloseCode.ProtocolError, "empty_frame");
      return;
    }
    connection.peer.close(RelayCloseCode.CounterpartOffline, "counterpart_offline");
  }

  #deliverP2PSignaling(
    connection: ConnectionState,
    frame: Buffer,
  ): RelayP2PSignalingDelivery {
    const forwarded = this.#router.forward(connection.peer, frame);
    if (!forwarded.ok) return forwarded.reason === "unattached" ? "closed" : "offline";
    const targetConnection = this.#connections.get(forwarded.target.id);
    if (!targetConnection) return "offline";
    return targetConnection.peer.sendSignalingData(frame);
  }

  #handleClosed(connection: ConnectionState): void {
    if (connection.closed) return;
    connection.closed = true;
    if (connection.handshakeTimer) {
      clearTimeout(connection.handshakeTimer);
      connection.handshakeTimer = null;
    }
    if (connection.revocationTimer) {
      clearTimeout(connection.revocationTimer);
      connection.revocationTimer = null;
    }
    const routeId = connection.routeId;
    connection.role = null;
    connection.routeId = null;
    this.#connections.delete(connection.peer.id);
    const detached = this.#router.detach(connection.peer);
    if (detached.routeRemoved && routeId) this.#p2pSignalingBridge.release(routeId);
    if (detached.counterpart) {
      const counterpartConnection = this.#connections.get(detached.counterpart.id);
      if (counterpartConnection && !counterpartConnection.closed) {
        this.#counterpartDisconnects += 1;
        counterpartConnection.peer.close(
          RelayCloseCode.CounterpartOffline,
          "counterpart_offline",
        );
      }
    }
  }

  #heartbeatSweep(): void {
    if (!this.#accepting) return;
    for (const connection of this.#connections.values()) {
      if (!connection.peer.isOpen()) continue;
      if (!connection.alive) {
        this.#heartbeatTimeouts += 1;
        connection.peer.terminate();
        continue;
      }
      connection.alive = false;
      try {
        connection.ws.ping();
      } catch {
        connection.peer.terminate();
      }
    }
  }

  #formatHost(address: string): string {
    return address.includes(":") ? `[${address}]` : address;
  }
}
