import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";

import type { DevicePublicBundle } from "../src/deviceTranscript.js";
import { encodeMobileNoisePreamble } from "../../mobile/src/transport/mobileNoisePreamble.js";
import {
  GatewayRelayConnectionManager,
  type GatewayRelayProtocolRuntime,
  type GatewayRelayTimer,
} from "../src/mobile/gateway/relayConnectionManager.js";
import type {
  GatewayNoiseHandshake,
  GatewayNoiseSession,
} from "../src/mobile/gateway/noiseTransport.js";
import type {
  GatewayRelaySocketConnection,
} from "../src/mobile/gateway/relaySocketFactory.js";

const ROUTE_ID = "route_revoke_race_012345";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";

class ManualRelaySocket implements GatewayRelaySocketConnection {
  readonly accepted = {
    connectionId: "55555555-5555-4555-8555-555555555555",
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
  };
  readonly closeCalls: Array<{ readonly code: number; readonly reason: string }> = [];
  #message: ((frame: Uint8Array) => void) | null = null;
  #close: ((event: { readonly code: number; readonly reason: string }) => void) | null = null;
  #closeHold: Promise<void> | null = null;
  #closed = false;

  async send(): Promise<void> {}

  onMessage(listener: (frame: Uint8Array) => void): () => void {
    this.#message = listener;
    return () => {
      if (this.#message === listener) this.#message = null;
    };
  }

  onClose(listener: (event: { readonly code: number; readonly reason: string }) => void): () => void {
    this.#close = listener;
    return () => {
      if (this.#close === listener) this.#close = null;
    };
  }

  async close(code = 1000, reason = "client_close"): Promise<void> {
    this.closeCalls.push({ code, reason });
    const hold = this.#closeHold;
    this.#closeHold = null;
    if (hold) await hold;
    if (this.#closed) return;
    this.#closed = true;
    this.#close?.({ code, reason });
  }

  holdNextClose(): () => void {
    let release!: () => void;
    this.#closeHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    return release;
  }

  emitMessage(frame: Uint8Array): void {
    if (!this.#closed) this.#message?.(Uint8Array.from(frame));
  }
}

class ManualTimer implements GatewayRelayTimer {
  readonly scheduled: Array<{ readonly handler: () => void; readonly delayMs: number }> = [];

  schedule(handler: () => void, delayMs: number): unknown {
    const handle = { handler, delayMs };
    this.scheduled.push(handle);
    return handle;
  }

  cancel(): void {}
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function preamble(): Uint8Array {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: DEVICE_ID,
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: 1_799_999_999_000,
  };
  return encodeMobileNoisePreamble(
    {
      protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s",
      protocolVersion: 1,
      gatewayId: "gw:v1:11111111-1111-4111-8111-111111111111",
      deviceId: DEVICE_ID,
      gatewayKeyEpoch: 1,
      deviceKeyEpoch: 3,
      capabilitySetDigest: Buffer.alloc(32, 1),
      route: { kind: "relay", routeId: ROUTE_ID },
      bootstrapDigest: Buffer.alloc(32, 2),
      connectionNonce: Buffer.alloc(32, 3),
    },
    bundle,
  );
}

function session(): GatewayNoiseSession {
  return {
    async seal(payload) {
      return payload;
    },
    async open(frame) {
      return frame;
    },
    async close() {},
  };
}

test("revoke cancels a hung startResponder before any auth can be installed", async () => {
  const race = setupWithSocket();
  await race.manager.ensureRoute(ROUTE_ID);
  race.socket.emitMessage(preamble());
  await waitFor(() => race.authorizeCalls() === 1, "initial authorization");

  let revoked = false;
  const revoke = race.manager.revokeDevice(DEVICE_ID).then(() => {
    revoked = true;
  });
  await waitFor(() => revoked, "non-blocking revocation");
  await revoke;

  let aborts = 0;
  const handshake: GatewayNoiseHandshake = {
    async readInitiatorMessage() {
      return new Uint8Array();
    },
    async createResponderMessage() {
      return Uint8Array.of(2);
    },
    async finish() {
      throw new Error("finish_must_not_run");
    },
    async abort() {
      aborts += 1;
    },
  };
  race.resolveResponder(handshake);
  await waitFor(() => aborts === 1, "late handshake abort");
  assert.equal(race.protocolConnections(), 0);
  assert.equal(race.timer.scheduled.length, 1);
  await race.manager.close();
});

test("authorization revoked while startResponder awaits is re-queried before install", async () => {
  const race = setupWithSocket();
  await race.manager.ensureRoute(ROUTE_ID);
  race.socket.emitMessage(preamble());
  await waitFor(() => race.authorizeCalls() === 1, "initial authorization");
  race.setAllowed(false);
  let aborts = 0;
  race.resolveResponder({
    async readInitiatorMessage() {
      throw new Error("read_must_not_run");
    },
    async createResponderMessage() {
      throw new Error("responder_must_not_run");
    },
    async finish() {
      throw new Error("finish_must_not_run");
    },
    async abort() {
      aborts += 1;
    },
  });
  await waitFor(() => aborts === 1, "revoked responder abort");
  assert.ok(race.authorizeCalls() >= 2);
  assert.equal(race.protocolConnections(), 0);
  assert.equal(race.socket.closeCalls.length, 1);
  await race.manager.close();
});

test("revoke cancels a hung initiator step and ignores its late resolution", async () => {
  const race = setupWithSocket();
  const read = deferred<Uint8Array>();
  let readCalls = 0;
  let responderCalls = 0;
  let aborts = 0;
  const handshake: GatewayNoiseHandshake = {
    async readInitiatorMessage() {
      readCalls += 1;
      return read.promise;
    },
    async createResponderMessage() {
      responderCalls += 1;
      return Uint8Array.of(2);
    },
    async finish() {
      return { handshakeHash: Buffer.alloc(32), session: session() };
    },
    async abort() {
      aborts += 1;
      await new Promise<void>(() => {});
    },
  };
  race.resolveResponder(handshake);
  await race.manager.ensureRoute(ROUTE_ID);
  race.socket.emitMessage(preamble());
  await waitFor(() => race.authorizeCalls() >= 1, "preamble authorization");
  race.socket.emitMessage(Uint8Array.of(1, 2, 3));
  await waitFor(() => readCalls === 1, "initiator read");

  let revoked = false;
  await race.manager.revokeDevice(DEVICE_ID).then(() => {
    revoked = true;
  });
  assert.equal(revoked, true);
  assert.ok(aborts >= 1);
  read.resolve(new Uint8Array());
  for (let index = 0; index < 6; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(responderCalls, 0);
  assert.equal(race.protocolConnections(), 0);
  await race.manager.close();
});

test("Relay retired write state remains visible while socket close awaits", async () => {
  let socket!: ManualRelaySocket;
  let protocolInFlight = 1;
  let protocolConnections = 0;
  let protocolCloseCalls = 0;
  let authorizeCalls = 0;
  let routeGeneration = 0;
  const sessionStartedAt = 1_800_000_000_000;
  const timer = new ManualTimer();
  const runtime = {
    authorizeNoiseConnection() {
      authorizeCalls += 1;
      return {
        auth: {
          userId: "owner",
          deviceId: DEVICE_ID,
          grantRevision: "1",
          grants: ["sessions.write"],
        },
        expectedDeviceX25519PublicKey: Buffer.alloc(32, 4),
      };
    },
    createProtocolConnection() {
      protocolConnections += 1;
      return {
        receive: async () => {},
        close: async () => {
          protocolCloseCalls += 1;
        },
        invalidateAuthorization: async () => {},
        inFlightCount: () => protocolInFlight,
        outcomeUnknownCount: () => 0,
      };
    },
    gatewayRelayCredential() {
      return {
        origin: "wss://relay.example.test",
        credential: Buffer.alloc(32, 5),
        expiresAt: Date.now() + 60_000,
      };
    },
    gatewayRelayPrivateKey() {
      return Buffer.alloc(32, 6);
    },
    noiseTransport: {
      async startResponder() {
        return {
          async readInitiatorMessage() {
            return new Uint8Array();
          },
          async createResponderMessage() {
            return Uint8Array.of(2);
          },
          async finish() {
            return { handshakeHash: Buffer.alloc(32), session: session() };
          },
          async abort() {},
        };
      },
      async close() {},
    },
  } as unknown as GatewayRelayProtocolRuntime;
  const manager = new GatewayRelayConnectionManager({
    runtime,
    socketFactory: {
      async open() {
        socket = new ManualRelaySocket();
        return socket;
      },
    },
    timer,
    now: () => sessionStartedAt,
    nextRouteGeneration: () => {
      routeGeneration += 1;
      return routeGeneration;
    },
  });
  await manager.ensureRoute(ROUTE_ID);
  socket.emitMessage(preamble());
  await waitFor(() => authorizeCalls >= 2, "preamble authorization");
  socket.emitMessage(Uint8Array.of(1, 2, 3));
  await waitFor(() => protocolConnections === 1, "Relay protocol connection");
  assert.deepEqual(manager.inspectP2pRoute(ROUTE_ID, DEVICE_ID, "55555555-5555-4555-8555-555555555555"), {
    relayRouteId: ROUTE_ID,
    relaySessionId: "55555555-5555-4555-8555-555555555555",
    routeGeneration: 1,
    sessionStartedAt,
    userId: "owner",
    deviceId: DEVICE_ID,
    grantRevision: 1,
    capabilitySetDigest: "01".repeat(32),
    bootstrapDigest: "02".repeat(32),
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 3,
    relayHealthy: true,
  });
  assert.equal(
    manager.inspectP2pRoute(ROUTE_ID, DEVICE_ID, "another-connection"),
    null,
  );

  const releaseClose = socket.holdNextClose();
  const revocation = manager.revokeDevice(DEVICE_ID);
  assert.deepEqual(manager.inspectWriteState(DEVICE_ID), {
    inspectable: true,
    connections: 1,
    inFlightWrites: 1,
  });
  releaseClose();
  await revocation;
  await waitFor(() => protocolCloseCalls === 1, "retired connection close");
  assert.equal(
    manager.inspectP2pRoute(ROUTE_ID, DEVICE_ID, "55555555-5555-4555-8555-555555555555"),
    null,
  );
  assert.deepEqual(manager.inspectWriteState(DEVICE_ID), {
    inspectable: true,
    connections: 1,
    inFlightWrites: 1,
  });
  protocolInFlight = 0;
  assert.deepEqual(manager.inspectWriteState(DEVICE_ID), {
    inspectable: true,
    connections: 0,
    inFlightWrites: 0,
  });
  await manager.close();
});

function setupWithSocket() {
  let allowed = true;
  let authorizeCalls = 0;
  let protocolConnections = 0;
  let socket!: ManualRelaySocket;
  const responder = deferred<GatewayNoiseHandshake>();
  const timer = new ManualTimer();
  const runtime = {
    authorizeNoiseConnection() {
      authorizeCalls += 1;
      return allowed
        ? {
            auth: {
              userId: "owner",
              deviceId: DEVICE_ID,
              grantRevision: "1",
              grants: ["sessions.read"],
            },
            expectedDeviceX25519PublicKey: Buffer.alloc(32, 4),
          }
        : null;
    },
    createProtocolConnection() {
      protocolConnections += 1;
      throw new Error("protocol_must_not_be_created");
    },
    gatewayRelayCredential() {
      return {
        origin: "wss://relay.example.test",
        credential: Buffer.alloc(32, 5),
        expiresAt: Date.now() + 60_000,
      };
    },
    gatewayRelayPrivateKey() {
      return Buffer.alloc(32, 6);
    },
    noiseTransport: {
      startResponder() {
        return responder.promise;
      },
      async close() {},
    },
  } as unknown as GatewayRelayProtocolRuntime;
  const manager = new GatewayRelayConnectionManager({
    runtime,
    socketFactory: {
      async open() {
        socket = new ManualRelaySocket();
        return socket;
      },
    },
    timer,
    retryPolicy: { initialDelayMs: 10, maxDelayMs: 20 },
  });
  return {
    manager,
    get socket(): ManualRelaySocket {
      return socket;
    },
    timer,
    setAllowed(value: boolean) {
      allowed = value;
    },
    resolveResponder(handshake: GatewayNoiseHandshake) {
      responder.resolve(handshake);
    },
    authorizeCalls: () => authorizeCalls,
    protocolConnections: () => protocolConnections,
  };
}
