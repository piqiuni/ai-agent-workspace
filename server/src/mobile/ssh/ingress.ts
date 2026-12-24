import net from "node:net";
import type { DatabaseSync } from "node:sqlite";
import {
  LengthPrefixedMessageDecoder,
  encodeLengthPrefixedMessage,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";
import { MAX_NOISE_OUTER_FRAME_BYTES } from "@sovrel/p2p-transport";

import type { DevicePublicBundle } from "../../deviceTranscript.js";
import { dispatchMobileProtocolPlaintext } from "../composer/binaryDispatch.js";
import {
  decodeGatewayNoisePreamble,
  type DecodedGatewayNoisePreamble,
} from "../gateway/noisePreamble.js";
import type {
  GatewayNoiseHandshake,
  GatewayNoiseSession,
  GatewayNoiseTransport,
} from "../gateway/noiseTransport.js";
import type { MobileIdentityRepository } from "../identity/repository.js";
import type { MobileIdentityService } from "../identity/service.js";
import type { MobileRoute } from "../identity/types.js";
import type { MobileProtocolConnection } from "../protocol/connection.js";
import type { MobileAuthContext } from "../protocol/types.js";
import {
  authorizeSshNoiseConnection,
  ensureSshDirectBindingSchema,
  recordSshPairingBinding,
  sameRoute,
  type SshNoiseAuthorization,
  type SshNoiseAuthorizationDependencies,
} from "./authorization.js";
import { assertVerifiedSshDirectPolicy } from "./policy.js";
import {
  AUTHORIZATION_REVOKED_TERMINAL,
  isAuthorizationRevokedFailure,
  TERMINAL_WRITE_TIMEOUT_MS,
  withTimeout,
} from "./terminalSignal.js";
import {
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_MOBILE_PROTOCOL_PORT,
  type SshDirectPolicy,
} from "./types.js";

const MAX_PREAMBLE_BYTES = 4_096;
const MAX_QUEUED_BYTES = 256 * 1024;
const PREAMBLE_MAGIC = Buffer.from("SGP1", "ascii");
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_REVALIDATE_INTERVAL_MS = 1_000;
const PENDING_METHODS = new Set([
  "capability.list",
  "pairing.enroll",
  "pairing.status",
]);

export interface SshDirectIngressRuntime {
  readonly enabled: boolean;
  readonly gateway: {
    readonly gatewayId: string;
    readonly keyEpoch: number;
    readonly publicBundle: SshNoiseAuthorizationDependencies["gatewayPublicBundle"];
    readonly x25519Seed: Buffer;
  };
  readonly identityService: Pick<MobileIdentityService, "authContextForDevice">;
  readonly identityRepository: Pick<
    MobileIdentityRepository,
    "findDeviceById" | "findIntentById" | "listActiveGrants"
  >;
  readonly noiseTransport: GatewayNoiseTransport;
  createProtocolConnection(input: {
    readonly auth: MobileAuthContext;
    readonly send: (message: ProtocolMessage) => Promise<void>;
  }): MobileProtocolConnection;
}

export interface SshDirectIngressOptions {
  readonly database: DatabaseSync;
  readonly gatewayHttpPort: number;
  readonly policy: SshDirectPolicy;
  readonly host?: typeof SSH_DIRECT_LOOPBACK_HOST;
  readonly port?: number;
  readonly maxConnections?: number;
  readonly handshakeTimeoutMs?: number;
  readonly revalidateIntervalMs?: number;
  readonly now?: () => number;
  readonly onAuthorizationRevoked?: (input: {
    readonly deviceId: string;
    readonly route: SshNoiseAuthorization["route"];
    readonly cause: string;
  }) => Promise<void> | void;
}

export interface SshDirectIngressStats {
  readonly accepted: number;
  readonly rejected: number;
  readonly active: number;
  readonly pending: number;
  readonly handshakesCompleted: number;
  readonly closed: boolean;
}

type ConnectionStage = "await-preamble" | "await-initiator" | "session";

interface ConnectionState {
  readonly socket: net.Socket;
  stage: ConnectionStage;
  buffer: Buffer;
  chain: Promise<void>;
  sendChain: Promise<void>;
  preamble: DecodedGatewayNoisePreamble | null;
  authorization: SshNoiseAuthorization | null;
  handshake: GatewayNoiseHandshake | null;
  session: GatewayNoiseSession | null;
  connection: MobileProtocolConnection | null;
  decoder: LengthPrefixedMessageDecoder;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  completedHandshake: boolean;
  terminating: boolean;
}

interface FrameExtraction {
  readonly frames: readonly Buffer[];
  readonly rest: Buffer;
  readonly invalid: boolean;
}

export class SshDirectProtocolIngress {
  readonly #runtime: SshDirectIngressRuntime;
  readonly #authorization: SshNoiseAuthorizationDependencies;
  readonly #host: typeof SSH_DIRECT_LOOPBACK_HOST;
  readonly #port: number;
  readonly #maxConnections: number;
  readonly #handshakeTimeoutMs: number;
  readonly #revalidateIntervalMs: number;
  readonly #onAuthorizationRevoked?: SshDirectIngressOptions["onAuthorizationRevoked"];
  readonly #sessions = new Map<net.Socket, ConnectionState>();
  #server: net.Server | null = null;
  #revalidateTimer: ReturnType<typeof setInterval> | null = null;
  #accepted = 0;
  #rejected = 0;
  #handshakesCompleted = 0;
  #closed = false;

  constructor(runtime: SshDirectIngressRuntime, options: SshDirectIngressOptions) {
    if (!runtime.enabled) throw new Error("mobile_protocol_disabled");
    if (!options || !validGatewayHttpPort(options.gatewayHttpPort)) {
      throw new Error("mobile_protocol_port_conflict");
    }
    const host = options.host ?? SSH_DIRECT_LOOPBACK_HOST;
    if (host !== SSH_DIRECT_LOOPBACK_HOST) {
      throw new RangeError("ssh_mobile_protocol_listener_must_be_loopback");
    }
    const port = options.port ?? SSH_DIRECT_MOBILE_PROTOCOL_PORT;
    if (
      !Number.isSafeInteger(port) ||
      port < 1024 ||
      port > 65_535 ||
      port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
      port === options.gatewayHttpPort
    ) {
      throw new RangeError("ssh_mobile_protocol_port_invalid");
    }
    assertVerifiedSshDirectPolicy(options.policy, {
      gatewayHttpPort: options.gatewayHttpPort,
      mobileProtocolPort: port,
    });
    const maxConnections = options.maxConnections ?? SSH_DIRECT_MAX_CONNECTIONS;
    if (
      !Number.isSafeInteger(maxConnections) ||
      maxConnections < 1 ||
      maxConnections > SSH_DIRECT_MAX_CONNECTIONS
    ) {
      throw new RangeError("ssh_mobile_protocol_max_connections_invalid");
    }
    const handshakeTimeoutMs =
      options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    if (
      !Number.isSafeInteger(handshakeTimeoutMs) ||
      handshakeTimeoutMs < 1 ||
      handshakeTimeoutMs > 60_000
    ) {
      throw new RangeError("ssh_mobile_protocol_timeout_invalid");
    }
    const revalidateIntervalMs =
      options.revalidateIntervalMs ?? DEFAULT_REVALIDATE_INTERVAL_MS;
    if (
      !Number.isSafeInteger(revalidateIntervalMs) ||
      revalidateIntervalMs < 10 ||
      revalidateIntervalMs > 60_000
    ) {
      throw new RangeError("ssh_mobile_protocol_revalidate_invalid");
    }
    this.#runtime = runtime;
    this.#host = host;
    this.#port = port;
    this.#maxConnections = maxConnections;
    this.#handshakeTimeoutMs = handshakeTimeoutMs;
    this.#revalidateIntervalMs = revalidateIntervalMs;
    this.#onAuthorizationRevoked = options.onAuthorizationRevoked;
    this.#authorization = {
      database: options.database,
      gatewayId: runtime.gateway.gatewayId,
      gatewayKeyEpoch: runtime.gateway.keyEpoch,
      gatewayPublicBundle: runtime.gateway.publicBundle,
      gatewayHttpPort: options.gatewayHttpPort,
      mobileProtocolPort: port,
      policy: options.policy,
      identityService: runtime.identityService,
      identityRepository: runtime.identityRepository,
      now: options.now ?? Date.now,
    };
    ensureSshDirectBindingSchema(options.database);
  }

  address(): net.AddressInfo | null {
    const address = this.#server?.address();
    return address && typeof address !== "string" ? address : null;
  }

  stats(): SshDirectIngressStats {
    let pending = 0;
    for (const state of this.#sessions.values()) {
      if (state.stage !== "session") pending += 1;
    }
    return Object.freeze({
      accepted: this.#accepted,
      rejected: this.#rejected,
      active: this.#sessions.size,
      pending,
      handshakesCompleted: this.#handshakesCompleted,
      closed: this.#closed,
    });
  }

  async listen(): Promise<net.AddressInfo> {
    if (this.#closed) throw new Error("ssh_mobile_protocol_ingress_closed");
    if (this.#server) throw new Error("ssh_mobile_protocol_ingress_started");
    const server = net.createServer({ pauseOnConnect: true }, (socket) => {
      this.#accept(socket);
    });
    server.maxConnections = this.#maxConnections;
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.#port, this.#host);
    }).catch((error: unknown) => {
      this.#server = null;
      try {
        server.close();
      } catch {
        // The listener never reached the listening state.
      }
      throw error;
    });
    this.#revalidateTimer = setInterval(() => {
      this.#revalidateActiveSessions();
    }, this.#revalidateIntervalMs);
    this.#revalidateTimer.unref?.();
    const address = server.address();
    if (!address || typeof address === "string") {
      await this.close();
      throw new Error("ssh_mobile_protocol_ingress_address_invalid");
    }
    return address;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const targets = [...this.#sessions.values()].filter(
      (state) =>
        state.authorization?.auth.deviceId === deviceId ||
        state.preamble?.devicePublicBundle.deviceId === deviceId,
    );
    await Promise.all(
      targets.map((state) => this.#revokeAuthorization(state, "device_revoked", true)),
    );
  }

  async revokeRoute(deviceId: string, route: MobileRoute, cause = "owner_removed"): Promise<void> {
    const targets = [...this.#sessions.values()].filter(
      (state) =>
        state.authorization?.auth.deviceId === deviceId &&
        sameRoute(route, state.authorization.route),
    );
    await Promise.all(
      targets.map((state) => this.#revokeAuthorization(state, cause, true)),
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#revalidateTimer) {
      clearInterval(this.#revalidateTimer);
      this.#revalidateTimer = null;
    }
    const server = this.#server;
    this.#server = null;
    await Promise.all(
      [...this.#sessions.values()].map((state) =>
        this.#closeState(state, "gateway_shutdown", false),
      ),
    );
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      }).catch(() => {});
    }
  }

  #accept(socket: net.Socket): void {
    if (this.#closed || this.#sessions.size >= this.#maxConnections) {
      this.#rejected += 1;
      socket.destroy();
      return;
    }
    if (!isLoopbackPeer(socket.remoteAddress)) {
      this.#rejected += 1;
      socket.destroy();
      return;
    }
    this.#accepted += 1;
    const state: ConnectionState = {
      socket,
      stage: "await-preamble",
      buffer: Buffer.alloc(0),
      chain: Promise.resolve(),
      sendChain: Promise.resolve(),
      preamble: null,
      authorization: null,
      handshake: null,
      session: null,
      connection: null,
      decoder: new LengthPrefixedMessageDecoder(),
      handshakeTimer: null,
      closed: false,
      completedHandshake: false,
      terminating: false,
    };
    this.#sessions.set(socket, state);
    state.handshakeTimer = setTimeout(() => {
      void this.#closeState(state, "handshake_timeout", true);
    }, this.#handshakeTimeoutMs);
    state.handshakeTimer.unref?.();
    socket.on("data", (chunk: Buffer) => {
      socket.pause();
      state.chain = state.chain
        .then(() => this.#handleChunk(state, chunk))
        .catch((error: unknown) =>
          isAuthorizationRevokedFailure(error)
            ? this.#revokeAuthorization(state, "authorization_changed", true)
            : this.#closeState(state, "protocol_error", true),
        )
        .finally(() => {
          if (!state.closed && !socket.destroyed) socket.resume();
        });
    });
    const close = () => {
      void this.#closeState(
        state,
        state.completedHandshake ? "client_closed" : "handshake_closed",
        false,
      );
    };
    socket.once("end", close);
    socket.once("close", close);
    socket.once("error", close);
    socket.resume();
  }

  async #handleChunk(state: ConnectionState, chunk: Buffer): Promise<void> {
    if (state.closed) return;
    if (chunk.byteLength === 0) return;
    if (state.buffer.byteLength + chunk.byteLength > MAX_QUEUED_BYTES) {
      throw new Error("ssh_mobile_protocol_buffer_exceeded");
    }
    state.buffer = Buffer.concat([state.buffer, chunk]);
    if (state.stage === "await-preamble") {
      const extracted = extractPreamble(state.buffer);
      if (extracted.invalid) throw new Error("ssh_mobile_protocol_preamble_invalid");
      if (extracted.frames.length === 0) return;
      state.buffer = extracted.rest;
      await this.#handlePreamble(state, extracted.frames[0]!);
      if (state.closed) return;
    }
    while (state.stage !== "await-preamble" && state.buffer.byteLength >= 4) {
      const frame = extractOuterFrame(state.buffer);
      if (frame.invalid) throw new Error("ssh_mobile_protocol_frame_invalid");
      if (!frame.frame) break;
      state.buffer = frame.rest;
      if (state.stage === "await-initiator") {
        await this.#handleInitiator(state, frame.frame);
      } else if (state.stage === "session") {
        await this.#handleSessionFrame(state, frame.frame);
      }
      if (state.closed) return;
    }
  }

  async #handlePreamble(state: ConnectionState, frame: Buffer): Promise<void> {
    const preamble = decodeGatewayNoisePreamble(frame);
    const authorization = preamble
      ? authorizeSshNoiseConnection(this.#authorization, preamble)
      : null;
    if (!preamble || !authorization) throw new Error("ssh_noise_authorization_rejected");
    const gatewayPrivateKey = Buffer.from(this.#runtime.gateway.x25519Seed);
    let handshake: GatewayNoiseHandshake;
    try {
      handshake = await this.#runtime.noiseTransport.startResponder({
        binding: preamble.binding,
        gatewayX25519PrivateKey: gatewayPrivateKey,
      });
    } finally {
      gatewayPrivateKey.fill(0);
    }
    if (state.closed) {
      await handshake.abort().catch(() => {});
      return;
    }
    state.preamble = preamble;
    state.authorization = authorization;
    state.handshake = handshake;
    state.stage = "await-initiator";
  }

  async #handleInitiator(state: ConnectionState, frame: Buffer): Promise<void> {
    const stateHandshake = state.handshake;
    const preamble = state.preamble;
    if (!stateHandshake || !preamble) throw new Error("ssh_handshake_missing");
    const payload = await stateHandshake.readInitiatorMessage(frame);
    if (payload.byteLength !== 0) throw new Error("ssh_handshake_payload_invalid");
    let current = this.#currentAuthorization(state);
    if (!current) {
      await stateHandshake.abort().catch(() => {});
      throw new Error("ssh_authorization_changed");
    }
    const response = await stateHandshake.createResponderMessage();
    current = this.#currentAuthorization(state);
    if (!current) {
      await stateHandshake.abort().catch(() => {});
      throw new Error("ssh_authorization_changed");
    }
    await this.#sendRaw(state, response);
    current = this.#currentAuthorization(state);
    if (!current) {
      await stateHandshake.abort().catch(() => {});
      throw new Error("ssh_authorization_changed");
    }
    const finished = await stateHandshake.finish(current.expectedDeviceX25519PublicKey);
    current = this.#currentAuthorization(state);
    if (!current) {
      await finished.session.close().catch(() => {});
      throw new Error("ssh_authorization_changed");
    }
    state.handshake = null;
    state.session = finished.session;
    state.connection = this.#runtime.createProtocolConnection({
      auth: current.auth,
      send: (message) => this.#sendProtocol(state, message),
    });
    state.stage = "session";
    state.completedHandshake = true;
    this.#handshakesCompleted += 1;
    if (state.handshakeTimer) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    }
  }

  async #handleSessionFrame(state: ConnectionState, frame: Buffer): Promise<void> {
    if (!state.session || !state.connection) throw new Error("ssh_session_missing");
    this.#assertStillAuthorized(state);
    const plaintext = await state.session.open(frame);
    this.#assertStillAuthorized(state);
    const connection = state.connection;
    await dispatchMobileProtocolPlaintext({
      connection,
      decoder: state.decoder,
      plaintext,
      acceptBinary: () => {
        this.#assertStillAuthorized(state);
        if (state.authorization?.pending) {
          throw new Error("ssh_protocol_method_rejected");
        }
      },
      acceptJson: async (message) => {
        this.#assertStillAuthorized(state);
        if (!this.#allowProtocolMessage(state, message)) {
          throw new Error("ssh_protocol_method_rejected");
        }
        await connection.receive(message);
        if (connection.phase() === "closed") {
          throw new Error("ssh_protocol_closed");
        }
      },
    });
  }

  #allowProtocolMessage(
    state: ConnectionState,
    message: Record<string, unknown>,
  ): boolean {
    if (!state.authorization?.pending) return true;
    if (message.type === "hello") return true;
    if (message.type !== "request" || typeof message.method !== "string") {
      return false;
    }
    if (!PENDING_METHODS.has(message.method)) return false;
    if (message.method === "capability.list") return true;
    const params =
      typeof message.params === "object" &&
      message.params !== null &&
      !Array.isArray(message.params)
        ? (message.params as Record<string, unknown>)
        : null;
    if (!params || !state.preamble) return false;
    const devicePublicBundle = state.preamble.devicePublicBundle;
    if (message.method === "pairing.enroll") {
      if (!sameDeviceBundle(devicePublicBundle, params.devicePublicBundle)) return false;
    } else if (
      params.deviceId !== state.preamble.binding.deviceId ||
      params.gatewayId !== this.#runtime.gateway.gatewayId
    ) {
      return false;
    }
    return recordSshPairingBinding(this.#authorization, {
      bootstrap: params.bootstrap,
      binding: state.preamble.binding,
      devicePublicBundle,
      expectedUserId: state.authorization.auth.userId,
    });
  }

  async #sendProtocol(state: ConnectionState, message: ProtocolMessage): Promise<void> {
    if (!state.session || state.stage !== "session") {
      throw new Error("ssh_session_missing");
    }
    this.#assertStillAuthorized(state);
    const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
    const frame = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
    const sealed = await state.session.seal(frame);
    this.#assertStillAuthorized(state);
    await this.#sendRaw(state, sealed);
  }

  async #sendRaw(
    state: ConnectionState,
    frame: Uint8Array,
    allowTerminating = false,
  ): Promise<void> {
    if (
      state.closed ||
      (state.terminating && !allowTerminating) ||
      state.socket.destroyed
    ) {
      throw new Error("ssh_socket_closed");
    }
    state.sendChain = state.sendChain.then(
      () =>
        new Promise<void>((resolve, reject) => {
          state.socket.write(frame, (error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
    );
    await state.sendChain;
  }

  #currentAuthorization(state: ConnectionState): SshNoiseAuthorization | null {
    const preamble = state.preamble;
    if (!preamble || !state.authorization) return null;
    const current = authorizeSshNoiseConnection(this.#authorization, preamble);
    if (
      !current ||
      current.pending !== state.authorization.pending ||
      current.capabilityDigest !== state.authorization.capabilityDigest ||
      current.bootstrapDigest !== state.authorization.bootstrapDigest ||
      !sameAuthContext(current.auth, state.authorization.auth)
    ) {
      return null;
    }
    return current;
  }

  #assertStillAuthorized(state: ConnectionState): void {
    if (!this.#currentAuthorization(state)) {
      throw new Error("ssh_authorization_changed");
    }
  }

  #revalidateActiveSessions(): void {
    for (const state of this.#sessions.values()) {
      if (state.stage !== "session" || state.closed) continue;
      if (!this.#currentAuthorization(state)) {
        void this.#revokeAuthorization(state, "authorization_changed", true);
      }
    }
  }

  async #revokeAuthorization(
    state: ConnectionState,
    cause: string,
    rejected: boolean,
  ): Promise<void> {
    if (state.closed || state.terminating) return;
    state.terminating = true;
    const connection = state.connection;
    const session = state.session;
    const authorization = state.authorization;
    let sent = false;
    if (connection && session && !state.socket.destroyed) {
      try {
        const json = stringifyJson(
          JSON.parse(JSON.stringify(AUTHORIZATION_REVOKED_TERMINAL)) as JsonValue,
        );
        const frame = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
        const sealed = await session.seal(frame);
        await withTimeout(
          this.#sendRaw(state, sealed, true),
          TERMINAL_WRITE_TIMEOUT_MS,
        );
        sent = true;
      } catch {
        // Socket teardown still enforces revocation when the peer is already gone.
      }
      await connection.invalidateAuthorization().catch(() => {});
    }
    if (authorization && this.#onAuthorizationRevoked) {
      try {
        await this.#onAuthorizationRevoked({
          deviceId: authorization.auth.deviceId,
          route: authorization.route,
          cause,
        });
      } catch {
        // The durable authorized_keys ledger retains pending cleanup for retry.
      }
    }
    await this.#closeState(state, "authorization_revoked", rejected, true, sent);
  }

  async #closeState(
    state: ConnectionState,
    reason: string,
    rejected: boolean,
    bypassTerminating = false,
    graceful = false,
  ): Promise<void> {
    if (state.closed || (state.terminating && !bypassTerminating)) return;
    state.closed = true;
    if (rejected && !state.completedHandshake) this.#rejected += 1;
    if (state.handshakeTimer) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    }
    this.#sessions.delete(state.socket);
    const connection = state.connection;
    state.connection = null;
    const session = state.session;
    state.session = null;
    const handshake = state.handshake;
    state.handshake = null;
    if (!state.socket.destroyed) {
      if (graceful) {
        state.socket.end();
        const timer = setTimeout(() => {
          if (!state.socket.destroyed) state.socket.destroy();
        }, TERMINAL_WRITE_TIMEOUT_MS);
        timer.unref?.();
      } else {
        state.socket.destroy();
      }
    }
    await connection?.close(reason).catch(() => {});
    await session?.close().catch(() => {});
    await handshake?.abort().catch(() => {});
  }
}

export function createSshDirectProtocolIngress(
  runtime: SshDirectIngressRuntime,
  options: SshDirectIngressOptions,
): SshDirectProtocolIngress {
  return new SshDirectProtocolIngress(runtime, options);
}

export async function startSshDirectProtocolIngress(
  runtime: SshDirectIngressRuntime,
  options: SshDirectIngressOptions,
): Promise<{ readonly ingress: SshDirectProtocolIngress; readonly address: net.AddressInfo }> {
  const ingress = createSshDirectProtocolIngress(runtime, options);
  try {
    const address = await ingress.listen();
    return Object.freeze({ ingress, address });
  } catch (error) {
    await ingress.close().catch(() => {});
    throw error;
  }
}

function extractPreamble(buffer: Buffer): FrameExtraction {
  if (buffer.byteLength < 4) return { frames: [], rest: buffer, invalid: false };
  if (!buffer.subarray(0, 4).equals(PREAMBLE_MAGIC)) {
    return { frames: [], rest: buffer, invalid: true };
  }
  if (buffer.byteLength < 8) return { frames: [], rest: buffer, invalid: false };
  const length = buffer.readUInt32BE(4);
  if (length <= 0 || length > MAX_PREAMBLE_BYTES - 8) {
    return { frames: [], rest: buffer, invalid: true };
  }
  const total = 8 + length;
  if (buffer.byteLength < total) return { frames: [], rest: buffer, invalid: false };
  return {
    frames: [Buffer.from(buffer.subarray(0, total))],
    rest: Buffer.from(buffer.subarray(total)),
    invalid: false,
  };
}

function extractOuterFrame(buffer: Buffer): {
  readonly frame: Buffer | null;
  readonly rest: Buffer;
  readonly invalid: boolean;
} {
  const length = buffer.readUInt32BE(0);
  const total = 4 + length;
  if (length <= 0 || total > MAX_NOISE_OUTER_FRAME_BYTES) {
    return { frame: null, rest: buffer, invalid: true };
  }
  if (buffer.byteLength < total) {
    return { frame: null, rest: buffer, invalid: false };
  }
  return {
    frame: Buffer.from(buffer.subarray(0, total)),
    rest: Buffer.from(buffer.subarray(total)),
    invalid: false,
  };
}

function validGatewayHttpPort(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= 65_535 &&
    value !== SSH_DIRECT_MOBILE_PROTOCOL_PORT
  );
}

function isLoopbackPeer(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress === "127.0.0.1" ||
    remoteAddress === "::ffff:127.0.0.1" ||
    remoteAddress === "::1"
  );
}

function sameAuthContext(left: MobileAuthContext, right: MobileAuthContext): boolean {
  if (
    left.userId !== right.userId ||
    left.deviceId !== right.deviceId ||
    left.grantRevision !== right.grantRevision ||
    left.grants.length !== right.grants.length
  ) {
    return false;
  }
  const leftGrants = [...left.grants].sort();
  const rightGrants = [...right.grants].sort();
  return leftGrants.every((grant, index) => grant === rightGrants[index]);
}

function sameDeviceBundle(left: DevicePublicBundle, value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const right = value as Partial<DevicePublicBundle>;
  return (
    left.version === right.version &&
    left.deviceId === right.deviceId &&
    left.ed25519PublicKey === right.ed25519PublicKey &&
    left.x25519PublicKey === right.x25519PublicKey &&
    left.signingAlgorithm === right.signingAlgorithm &&
    left.encryptionAlgorithm === right.encryptionAlgorithm &&
    left.keyEpoch === right.keyEpoch &&
    left.createdAt === right.createdAt
  );
}
