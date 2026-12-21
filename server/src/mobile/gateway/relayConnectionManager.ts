import {
  LengthPrefixedMessageDecoder,
  encodeLengthPrefixedMessage,
  parseStrictJson,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";

import type { DevicePublicBundle } from "../../deviceTranscript.js";
import type { MobileAuthContext } from "../protocol/types.js";
import type { MobileProtocolConnection } from "../protocol/connection.js";
import { decodeGatewayNoisePreamble } from "./noisePreamble.js";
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
  session: GatewayNoiseSession | null;
  connection: MobileProtocolConnection | null;
  closed: boolean;
}

export class GatewayRelayConnectionManager {
  readonly #runtime: GatewayRelayProtocolRuntime;
  readonly #socketFactory: GatewayRelaySocketFactory;
  readonly #routes = new Map<string, RouteState>();
  readonly #ensuring = new Map<string, Promise<void>>();

  constructor(options: {
    readonly runtime: GatewayRelayProtocolRuntime;
    readonly socketFactory: GatewayRelaySocketFactory;
  }) {
    this.#runtime = options.runtime;
    this.#socketFactory = options.socketFactory;
  }

  async ensureRoute(routeId: string): Promise<void> {
    if (this.#routes.has(routeId)) return;
    const existing = this.#ensuring.get(routeId);
    if (existing) return existing;
    const pending = this.#openRoute(routeId).finally(() => {
      this.#ensuring.delete(routeId);
    });
    this.#ensuring.set(routeId, pending);
    return pending;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    const targets = [...this.#routes.values()].filter(
      (state) => state.auth?.deviceId === deviceId,
    );
    for (const state of targets) {
      await this.#resetSession(state);
      state.auth = null;
    }
  }

  async closeRoute(routeId: string, code = 1000, reason = "route_closed"): Promise<void> {
    const state = this.#routes.get(routeId);
    if (!state) return;
    state.closed = true;
    this.#routes.delete(routeId);
    await this.#resetSession(state);
    await state.socket.close(code, reason).catch(() => {});
  }

  async close(): Promise<void> {
    for (const routeId of [...this.#routes.keys()]) {
      await this.closeRoute(routeId, 1001, "gateway_shutdown");
    }
  }

  async #openRoute(routeId: string): Promise<void> {
    const credential = this.#runtime.gatewayRelayCredential(routeId);
    let socket: GatewayRelaySocketConnection;
    try {
      socket = await this.#socketFactory.open({
        origin: credential.origin,
        routeId,
        credential: credential.credential,
      });
    } finally {
      credential.credential.fill(0);
    }
    if (this.#routes.has(routeId)) {
      await socket.close(1000, "duplicate_route");
      return;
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
      session: null,
      connection: null,
      closed: false,
    };
    this.#routes.set(routeId, state);
    socket.onMessage((frame) => {
      state.chain = state.chain
        .then(() => this.#handleFrame(state, frame))
        .catch(async () => {
          await this.closeRoute(routeId, 1002, "gateway_protocol_error");
        });
    });
    socket.onClose(() => {
      if (state.closed) return;
      state.closed = true;
      this.#routes.delete(routeId);
      void this.#resetSession(state);
    });
  }

  async #handleFrame(state: RouteState, frame: Uint8Array): Promise<void> {
    if (state.closed) return;
    if (state.stage === "await-preamble") {
      const preamble = decodeGatewayNoisePreamble(frame);
      if (!preamble) throw new Error("noise_preamble_invalid");
      const authorized = this.#runtime.authorizeNoiseConnection(preamble);
      if (!authorized) throw new Error("noise_identity_rejected");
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
      state.handshake = handshake;
      state.expectedDeviceKey = authorized.expectedDeviceX25519PublicKey;
      state.auth = authorized.auth;
      state.stage = "await-initiator";
      return;
    }
    if (state.stage === "await-initiator") {
      if (!state.handshake || !state.expectedDeviceKey || !state.auth) {
        throw new Error("noise_handshake_missing");
      }
      const payload = await state.handshake.readInitiatorMessage(frame);
      if (payload.byteLength !== 0) throw new Error("noise_handshake_payload_invalid");
      const response = await state.handshake.createResponderMessage();
      await this.#sendRaw(state, response);
      const finished = await state.handshake.finish(state.expectedDeviceKey);
      state.handshake = null;
      state.expectedDeviceKey = null;
      state.session = finished.session;
      state.connection = this.#runtime.createProtocolConnection({
        auth: state.auth,
        send: (message) => this.#sendProtocol(state, message),
      });
      state.stage = "session";
      return;
    }
    if (!state.session || !state.connection) throw new Error("noise_session_missing");
    const plaintext = await state.session.open(frame);
    for (const payload of state.decoder.push(plaintext)) {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
      const message = parseStrictJson(text);
      if (typeof message !== "object" || message === null || Array.isArray(message)) {
        throw new Error("protocol_message_invalid");
      }
      await state.connection.receive(message);
    }
  }

  async #sendProtocol(state: RouteState, message: ProtocolMessage): Promise<void> {
    if (!state.session || state.stage !== "session") {
      throw new Error("noise_session_missing");
    }
    const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
    const frame = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
    const sealed = await state.session.seal(frame);
    await this.#sendRaw(state, sealed);
  }

  async #sendRaw(state: RouteState, frame: Uint8Array): Promise<void> {
    state.sendChain = state.sendChain.then(() => state.socket.send(frame));
    await state.sendChain;
  }

  async #resetSession(state: RouteState): Promise<void> {
    const connection = state.connection;
    state.connection = null;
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
  }

  #gatewayPrivateKey(): Uint8Array {
    return this.#runtime.gatewayRelayPrivateKey();
  }
}
