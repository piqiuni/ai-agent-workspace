import {
  LengthPrefixedMessageDecoder,
  encodeLengthPrefixedMessage,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";

import type { DevicePublicBundle } from "../../deviceTranscript.js";
import { dispatchMobileProtocolPlaintext } from "../composer/binaryDispatch.js";
import type { MobileAuthContext } from "../protocol/types.js";
import type { MobileProtocolConnection } from "../protocol/connection.js";
import type {
  GatewayP2pRelaySignalingHandler,
} from "../p2p/types.js";
import {
  looksLikeRelayP2pSignalingFrame,
} from "../p2p/relaySignalingFrame.js";
import { GatewayRelayP2pSignalingBridge } from "./relayP2pSignaling.js";
import {
  decodeGatewayNoisePreamble,
  type DecodedGatewayNoisePreamble,
} from "./noisePreamble.js";
import type {
  GatewayNoiseHandshake,
  GatewayNoiseSession,
  GatewayNoiseTransport,
} from "./noiseTransport.js";
import type {
  GatewayRelaySocketConnection,
  GatewayRelaySocketFactory,
} from "./relaySocketFactory.js";

export interface GatewayRelayProtocolRuntime {
  authorizeNoiseConnection(input: {
    readonly binding: import("./noiseTransport.js").GatewayNoiseBinding;
    readonly devicePublicBundle: DevicePublicBundle;
  }): {
    readonly auth: MobileAuthContext;
    readonly expectedDeviceX25519PublicKey: Uint8Array;
  } | null;
  createProtocolConnection(input: {
    readonly auth: MobileAuthContext;
    readonly send: (message: ProtocolMessage) => Promise<void>;
  }): MobileProtocolConnection;
  gatewayRelayCredential(routeId: string): {
    readonly origin: string;
    readonly credential: Uint8Array;
    readonly expiresAt: number;
  };
  gatewayRelayPrivateKey(): Uint8Array;
  readonly noiseTransport: GatewayNoiseTransport;
}

type RouteStage = "await-preamble" | "await-initiator" | "session";
const SAFE_ROUTE_SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

interface RouteState {
  readonly routeId: string;
  readonly socket: GatewayRelaySocketConnection;
  stage: RouteStage;
  readonly decoder: LengthPrefixedMessageDecoder;
  chain: Promise<void>;
  sendChain: Promise<void>;
  handshake: GatewayNoiseHandshake | null;
  expectedDeviceKey: Uint8Array | null;
  auth: MobileAuthContext | null;
  candidate: DecodedGatewayNoisePreamble | null;
  candidateDeviceId: string | null;
  generation: number;
  session: GatewayNoiseSession | null;
  connection: MobileProtocolConnection | null;
  sessionStartedAt: number | null;
  p2pRouteGeneration: number | null;
  closed: boolean;
}

interface DesiredRoute {
  attempts: number;
  timer: unknown | null;
}

export interface GatewayRelayRetryPolicy {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
}

export interface GatewayRelayTimer {
  schedule(handler: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

const DEFAULT_RETRY_POLICY: GatewayRelayRetryPolicy = Object.freeze({
  initialDelayMs: 250,
  maxDelayMs: 15_000,
});

const systemRelayTimer: GatewayRelayTimer = {
  schedule(handler, delayMs) {
    const timer = setTimeout(handler, delayMs);
    timer.unref?.();
    return timer;
  },
  cancel(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export class GatewayRelayConnectionManager {
  readonly #runtime: GatewayRelayProtocolRuntime;
  readonly #socketFactory: GatewayRelaySocketFactory;
  readonly #routes = new Map<string, RouteState>();
  readonly #ensuring = new Map<string, Promise<void>>();
  readonly #desired = new Map<string, DesiredRoute>();
  readonly #retiredWriteConnections: Array<{
    readonly deviceId: string;
    readonly connection: import("../protocol/connection.js").MobileProtocolConnection;
  }> = [];
  readonly #retryPolicy: GatewayRelayRetryPolicy;
  readonly #timer: GatewayRelayTimer;
  readonly #now: () => number;
  readonly #nextRouteGeneration:
    | ((routeId: string, deviceId: string) => number)
    | undefined;
  #p2pSignaling: GatewayP2pRelaySignalingHandler | null = null;
  #closed = false;

  constructor(options: {
    readonly runtime: GatewayRelayProtocolRuntime;
    readonly socketFactory: GatewayRelaySocketFactory;
    readonly retryPolicy?: GatewayRelayRetryPolicy;
    readonly timer?: GatewayRelayTimer;
    readonly now?: () => number;
    readonly nextRouteGeneration?: (
      routeId: string,
      deviceId: string,
    ) => number;
  }) {
    this.#runtime = options.runtime;
    this.#socketFactory = options.socketFactory;
    const policy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    if (
      !Number.isSafeInteger(policy.initialDelayMs) ||
      policy.initialDelayMs <= 0 ||
      !Number.isSafeInteger(policy.maxDelayMs) ||
      policy.maxDelayMs < policy.initialDelayMs
    ) {
      throw new RangeError("Relay retry policy is invalid");
    }
    this.#retryPolicy = policy;
    this.#timer = options.timer ?? systemRelayTimer;
    this.#now = options.now ?? Date.now;
    this.#nextRouteGeneration = options.nextRouteGeneration;
  }

  ensureRoute(routeId: string): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("gateway_relay_manager_closed"));
    let desired = this.#desired.get(routeId);
    if (!desired) {
      desired = { attempts: 0, timer: null };
      this.#desired.set(routeId, desired);
    }
    if (this.#routes.has(routeId)) return Promise.resolve();
    if (desired.timer !== null) {
      this.#timer.cancel(desired.timer);
      desired.timer = null;
    }
    const existing = this.#ensuring.get(routeId);
    if (existing) return existing;
    const pending = this.#openRoute(routeId).finally(() => {
      this.#ensuring.delete(routeId);
    });
    this.#ensuring.set(routeId, pending);
    return pending;
  }

  attachP2pSignaling(
    handler: GatewayP2pRelaySignalingHandler | null,
  ): void {
    this.#p2pSignaling = handler;
  }

  restoreRoutes(routeIds: readonly string[]): void {
    for (const routeId of routeIds) {
      void this.ensureRoute(routeId).catch(() => {});
    }
  }

  inspectWriteState(deviceId: string): {
    readonly inspectable: boolean;
    readonly connections: number;
    readonly inFlightWrites: number;
  } {
    let connections = 0;
    let inFlightWrites = 0;
    for (const state of this.#routes.values()) {
      if (!state.auth || state.auth.deviceId !== deviceId || !state.connection) continue;
      try {
        const count = state.connection.inFlightCount();
        if (!Number.isSafeInteger(count) || count < 0) {
          return { inspectable: false, connections: 0, inFlightWrites: 0 };
        }
        connections += 1;
        inFlightWrites += count;
      } catch {
        return { inspectable: false, connections: 0, inFlightWrites: 0 };
      }
    }
    for (let index = this.#retiredWriteConnections.length - 1; index >= 0; index -= 1) {
      const retired = this.#retiredWriteConnections[index]!;
      try {
        const count = retired.connection.inFlightCount();
        if (!Number.isSafeInteger(count) || count < 0) {
          return { inspectable: false, connections: 0, inFlightWrites: 0 };
        }
        if (count === 0) {
          this.#retiredWriteConnections.splice(index, 1);
          continue;
        }
        if (retired.deviceId !== deviceId) continue;
        connections += 1;
        inFlightWrites += count;
      } catch {
        return { inspectable: false, connections: 0, inFlightWrites: 0 };
      }
    }
    if (this.#retiredWriteConnections.length > 512) {
      return { inspectable: false, connections: 0, inFlightWrites: 0 };
    }
    return { inspectable: true, connections, inFlightWrites };
  }

  inspectP2pRoute(
    routeId: string,
    deviceId: string,
    connectionId: string,
  ): {
    readonly relayRouteId: string;
    readonly relaySessionId: string;
    readonly routeGeneration: number;
    readonly sessionStartedAt: number;
    readonly userId: string;
    readonly deviceId: string;
    readonly grantRevision: number;
    readonly capabilitySetDigest: string;
    readonly bootstrapDigest: string;
    readonly gatewayKeyEpoch: number;
    readonly deviceKeyEpoch: number;
    readonly relayHealthy: true;
  } | null {
    const state = this.#routes.get(routeId);
    const grantRevision = Number(state?.auth?.grantRevision);
    if (
      !state ||
      state.closed ||
      state.stage !== "session" ||
      !state.auth ||
      state.auth.deviceId !== deviceId ||
      state.auth.grants.length === 0 ||
      !Number.isSafeInteger(grantRevision) ||
      grantRevision < 1 ||
      !state.connection ||
      !state.session ||
      !state.candidate ||
      state.sessionStartedAt === null ||
      state.p2pRouteGeneration === null ||
      state.socket.accepted.connectionId !== connectionId ||
      state.candidate.binding.deviceId !== deviceId
    ) {
      return null;
    }
    const current = this.#currentSessionAuthorization(state);
    if (
      !current ||
      current.auth.deviceId !== deviceId ||
      !SAFE_ROUTE_SESSION_ID.test(connectionId)
    ) {
      return null;
    }
    return Object.freeze({
      relayRouteId: routeId,
      relaySessionId: state.socket.accepted.connectionId,
      routeGeneration: state.p2pRouteGeneration,
      sessionStartedAt: state.sessionStartedAt,
      userId: current.auth.userId,
      deviceId,
      grantRevision,
      capabilitySetDigest: Buffer.from(
        state.candidate.binding.capabilitySetDigest,
      ).toString("hex"),
      bootstrapDigest: Buffer.from(
        state.candidate.binding.bootstrapDigest,
      ).toString("hex"),
      gatewayKeyEpoch: state.candidate.binding.gatewayKeyEpoch,
      deviceKeyEpoch: state.candidate.binding.deviceKeyEpoch,
      relayHealthy: true as const,
    });
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const targets = [...this.#routes.values()].filter(
      (state) =>
        state.auth?.deviceId === deviceId || state.candidateDeviceId === deviceId,
    );
    for (const state of targets) {
      await this.#disconnectRoute(state, 1000, "device_revoked", true);
    }
  }

  async closeRoute(routeId: string, code = 1000, reason = "route_closed"): Promise<void> {
    const desired = this.#desired.get(routeId);
    if (desired?.timer !== null && desired !== undefined) {
      this.#timer.cancel(desired.timer);
      desired.timer = null;
    }
    this.#desired.delete(routeId);
    const state = this.#routes.get(routeId);
    if (!state) return;
    state.closed = true;
    this.#routes.delete(routeId);
    await this.#resetSession(state);
    await state.socket.close(code, reason).catch(() => {});
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const desired of this.#desired.values()) {
      if (desired.timer !== null) this.#timer.cancel(desired.timer);
      desired.timer = null;
    }
    this.#desired.clear();
    for (const routeId of [...this.#routes.keys()]) {
      await this.closeRoute(routeId, 1001, "gateway_shutdown");
    }
  }

  async #openRoute(routeId: string): Promise<void> {
    let credential: ReturnType<GatewayRelayProtocolRuntime["gatewayRelayCredential"]>;
    try {
      credential = this.#runtime.gatewayRelayCredential(routeId);
    } catch (error) {
      this.#scheduleRetry(routeId);
      throw error;
    }
    let socket: GatewayRelaySocketConnection;
    try {
      socket = await this.#socketFactory.open({
        origin: credential.origin,
        routeId,
        credential: credential.credential,
      });
    } catch (error) {
      this.#scheduleRetry(routeId);
      throw error;
    } finally {
      credential.credential.fill(0);
    }
    if (this.#closed || !this.#desired.has(routeId) || this.#routes.has(routeId)) {
      await socket.close(1000, "duplicate_route");
      return;
    }
    const desired = this.#desired.get(routeId)!;
    desired.attempts = 0;
    if (desired.timer !== null) {
      this.#timer.cancel(desired.timer);
      desired.timer = null;
    }
    const state: RouteState = {
      routeId,
      socket,
      stage: "await-preamble",
      decoder: new LengthPrefixedMessageDecoder(),
      chain: Promise.resolve(),
      sendChain: Promise.resolve(),
      handshake: null,
      expectedDeviceKey: null,
      auth: null,
      candidate: null,
      candidateDeviceId: null,
      generation: 0,
      session: null,
      connection: null,
      sessionStartedAt: null,
      p2pRouteGeneration: null,
      closed: false,
    };
    this.#routes.set(routeId, state);
    socket.onMessage((frame) => {
      state.chain = state.chain
        .then(() => this.#handleFrame(state, frame))
        .catch(async () => {
          await this.#disconnectRoute(state, 1002, "gateway_protocol_error", true);
        });
    });
    socket.onClose(() => {
      if (state.closed) return;
      state.closed = true;
      this.#routes.delete(routeId);
      void this.#resetSession(state).finally(() => this.#scheduleRetry(routeId));
    });
  }

  async #handleFrame(state: RouteState, frame: Uint8Array): Promise<void> {
    if (state.closed) return;
    if (state.stage === "await-preamble") {
      await this.#beginNoiseHandshake(state, frame);
      return;
    }
    const replacement = decodeGatewayNoisePreamble(frame);
    if (replacement) {
      await this.#resetSession(state);
      await this.#beginNoiseHandshake(state, frame);
      return;
    }
    if (looksLikeRelayP2pSignalingFrame(frame)) {
      if (state.stage === "session" && state.session && state.auth) {
        await this.#p2pBridge(state, state.generation).handleFrame(frame);
      }
      return;
    }
    if (state.stage === "await-initiator") {
      if (!state.handshake || !state.expectedDeviceKey || !state.auth) {
        throw new Error("noise_handshake_missing");
      }
      const handshake = state.handshake;
      const generation = state.generation;
      const payload = await handshake.readInitiatorMessage(frame);
      if (!this.#activeHandshake(state, generation, handshake)) {
        await handshake.abort().catch(() => {});
        return;
      }
      if (payload.byteLength !== 0) throw new Error("noise_handshake_payload_invalid");
      let current = this.#currentCandidateAuthorization(state);
      if (!current) {
        await handshake.abort().catch(() => {});
        throw new Error("noise_identity_revoked");
      }
      const response = await handshake.createResponderMessage();
      if (!this.#activeHandshake(state, generation, handshake)) {
        await handshake.abort().catch(() => {});
        return;
      }
      current = this.#currentCandidateAuthorization(state);
      if (!current) {
        await handshake.abort().catch(() => {});
        throw new Error("noise_identity_revoked");
      }
      await this.#sendRaw(state, response);
      if (!this.#activeHandshake(state, generation, handshake)) {
        await handshake.abort().catch(() => {});
        return;
      }
      current = this.#currentCandidateAuthorization(state);
      if (!current) {
        await handshake.abort().catch(() => {});
        throw new Error("noise_identity_revoked");
      }
      const finished = await handshake.finish(current.expectedDeviceX25519PublicKey);
      if (!this.#activeHandshake(state, generation, handshake)) {
        await finished.session.close().catch(() => {});
        return;
      }
      current = this.#currentCandidateAuthorization(state);
      if (!current) {
        await finished.session.close().catch(() => {});
        throw new Error("noise_identity_revoked");
      }
      state.handshake = null;
      state.expectedDeviceKey = null;
      state.session = finished.session;
      state.auth = current.auth;
      state.sessionStartedAt = this.#now();
      state.p2pRouteGeneration = this.#allocateP2pRouteGeneration(
        state.routeId,
        current.auth.deviceId,
      );
      state.connection = this.#runtime.createProtocolConnection({
        auth: state.auth,
        send: (message) => this.#sendProtocol(state, message),
      });
      state.stage = "session";
      return;
    }
    if (!state.session || !state.connection) throw new Error("noise_session_missing");
    if (!this.#currentSessionAuthorization(state)) {
      throw new Error("noise_identity_revoked");
    }
    const generation = state.generation;
    const plaintext = await state.session.open(frame);
    if (!this.#stillCurrent(state, generation)) return;
    const connection = state.connection;
    await dispatchMobileProtocolPlaintext({
      connection,
      decoder: state.decoder,
      plaintext,
      acceptBinary: () => {
        if (!this.#currentSessionAuthorization(state)) {
          throw new Error("noise_identity_revoked");
        }
      },
      acceptJson: async (message) => {
        if (!this.#currentSessionAuthorization(state)) {
          throw new Error("noise_identity_revoked");
        }
        await connection.receive(message);
      },
    });
  }

  async #beginNoiseHandshake(state: RouteState, frame: Uint8Array): Promise<void> {
    const preamble = decodeGatewayNoisePreamble(frame);
    if (!preamble) throw new Error("noise_preamble_invalid");
    const authorized = this.#runtime.authorizeNoiseConnection(preamble);
    if (!authorized) throw new Error("noise_identity_rejected");
    const generation = state.generation;
    state.candidate = preamble;
    state.candidateDeviceId = preamble.binding.deviceId;
    const gatewayPrivateKey = this.#gatewayPrivateKey();
    let handshake: GatewayNoiseHandshake;
    try {
      handshake = await this.#runtime.noiseTransport.startResponder({
        binding: preamble.binding,
        gatewayX25519PrivateKey: gatewayPrivateKey,
      });
    } finally {
      gatewayPrivateKey.fill(0);
    }
    if (!this.#stillCurrent(state, generation)) {
      await handshake.abort().catch(() => {});
      return;
    }
    const current = this.#currentCandidateAuthorization(state);
    if (!current) {
      await handshake.abort().catch(() => {});
      throw new Error("noise_identity_revoked");
    }
    state.handshake = handshake;
    state.expectedDeviceKey = current.expectedDeviceX25519PublicKey;
    state.auth = current.auth;
    state.stage = "await-initiator";
  }

  async #sendProtocol(state: RouteState, message: ProtocolMessage): Promise<void> {
    if (!state.session || state.stage !== "session") {
      throw new Error("noise_session_missing");
    }
    if (!this.#currentSessionAuthorization(state)) {
      throw new Error("noise_identity_revoked");
    }
    const generation = state.generation;
    const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
    const frame = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
    await this.#p2pBridge(state, generation).sendSessionPayload(frame, false);
  }

  #p2pBridge(
    state: RouteState,
    generation: number,
  ): GatewayRelayP2pSignalingBridge {
    if (!state.session || !state.auth) {
      throw new Error("noise_session_missing");
    }
    return new GatewayRelayP2pSignalingBridge({
      routeId: state.routeId,
      connectionId: state.socket.accepted.connectionId,
      generation,
      userId: state.auth.userId,
      deviceId: state.auth.deviceId,
      socket: state.socket,
      session: state.session,
      handler: this.#p2pSignaling,
      isCurrent: () => this.#stillCurrent(state, generation),
      authorize: () => this.#currentSessionAuthorization(state) !== null,
      enqueue: (operation) => this.#enqueueSessionOperation(state, operation),
    });
  }

  #enqueueSessionOperation(
    state: RouteState,
    operation: () => Promise<void>,
  ): Promise<void> {
    const pending = state.sendChain.then(operation);
    state.sendChain = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async #sendRaw(state: RouteState, frame: Uint8Array): Promise<void> {
    state.sendChain = state.sendChain.then(() => state.socket.send(frame));
    await state.sendChain;
  }

  async #resetSession(state: RouteState): Promise<void> {
    const p2pConnectionId =
      state.connection === null ? null : state.socket.accepted.connectionId;
    state.generation += 1;
    state.candidate = null;
    state.candidateDeviceId = null;
    this.#retireWriteConnection(state);
    state.auth = null;
    const connection = state.connection;
    state.connection = null;
    state.sessionStartedAt = null;
    state.p2pRouteGeneration = null;
    if (connection) {
      await connection.close("gateway_session_reset").catch(() => {});
    }
    const session = state.session;
    state.session = null;
    if (session) await session.close().catch(() => {});
    const handshake = state.handshake;
    state.handshake = null;
    if (handshake) await handshake.abort().catch(() => {});
    state.expectedDeviceKey = null;
    state.stage = "await-preamble";
    if (p2pConnectionId !== null && this.#p2pSignaling) {
      await Promise.resolve(
        this.#p2pSignaling.closeConnection(p2pConnectionId),
      ).catch(() => {});
    }
  }

  #stillCurrent(state: RouteState, generation: number): boolean {
    return !state.closed && state.generation === generation && state.candidate !== null;
  }

  #activeHandshake(
    state: RouteState,
    generation: number,
    handshake: GatewayNoiseHandshake,
  ): boolean {
    return this.#stillCurrent(state, generation) && state.handshake === handshake;
  }

  #currentCandidateAuthorization(state: RouteState) {
    return state.candidate ? this.#runtime.authorizeNoiseConnection(state.candidate) : null;
  }

  #currentSessionAuthorization(state: RouteState) {
    const current = this.#currentCandidateAuthorization(state);
    if (!current || !sameAuthContext(state.auth, current.auth)) return null;
    return current;
  }

  async #disconnectRoute(
    state: RouteState,
    code: number,
    reason: string,
    reconnect: boolean,
  ): Promise<void> {
    if (state.closed) return;
    state.closed = true;
    this.#routes.delete(state.routeId);
    state.generation += 1;
    state.candidate = null;
    state.candidateDeviceId = null;
    this.#retireWriteConnection(state);
    await state.socket.close(code, reason).catch(() => {});
    if (reconnect) this.#scheduleRetry(state.routeId);
    void this.#resetSession(state).catch(() => {});
  }

  #retireWriteConnection(state: RouteState): void {
    const deviceId = state.auth?.deviceId;
    const connection = state.connection;
    if (
      !deviceId ||
      !connection ||
      this.#retiredWriteConnections.some((entry) => entry.connection === connection)
    ) {
      return;
    }
    this.#retiredWriteConnections.push({ deviceId, connection });
  }

  #allocateP2pRouteGeneration(routeId: string, deviceId: string): number | null {
    if (!this.#nextRouteGeneration) return null;
    try {
      const generation = this.#nextRouteGeneration(routeId, deviceId);
      return Number.isSafeInteger(generation) && generation >= 1 ? generation : null;
    } catch {
      return null;
    }
  }

  #scheduleRetry(routeId: string): void {
    const desired = this.#desired.get(routeId);
    if (this.#closed || !desired || desired.timer !== null || this.#routes.has(routeId)) {
      return;
    }
    desired.attempts = Math.min(desired.attempts + 1, 30);
    const exponent = Math.min(desired.attempts - 1, 10);
    const delayMs = Math.min(
      this.#retryPolicy.maxDelayMs,
      this.#retryPolicy.initialDelayMs * 2 ** exponent,
    );
    desired.timer = this.#timer.schedule(() => {
      desired.timer = null;
      if (this.#closed || this.#desired.get(routeId) !== desired) return;
      void this.ensureRoute(routeId).catch(() => {});
    }, delayMs);
  }

  #gatewayPrivateKey(): Uint8Array {
    return this.#runtime.gatewayRelayPrivateKey();
  }
}

function sameAuthContext(
  left: MobileAuthContext | null,
  right: MobileAuthContext,
): boolean {
  if (
    !left ||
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
