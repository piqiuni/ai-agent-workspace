import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { deviceKeyFingerprint, type DevicePublicBundle } from "../src/deviceTranscript.js";
import {
  createMobileGatewayRuntime,
  type MobileGatewayRuntime,
} from "../src/mobile/gateway/runtime.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import type {
  GatewayRelaySocketConnection,
  GatewayRelaySocketFactory,
} from "../src/mobile/gateway/relaySocketFactory.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  deriveRelayEpochCredential,
  deriveRelaySeed,
} from "../src/mobile/relay/derivation.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:77777777-7777-4777-8777-777777777777";
const ROUTE_ID = "route_persistent_012345";
const REFRESH_OPERATION = "88888888-8888-4888-8888-888888888888";
const MASTER = Buffer.alloc(32, 7);

class ManualRelaySocket implements GatewayRelaySocketConnection {
  readonly accepted = {
    connectionId: "55555555-5555-4555-8555-555555555555",
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
  };
  readonly sent: Uint8Array[] = [];
  readonly closeCalls: Array<{ readonly code: number; readonly reason: string }> = [];
  #message: ((frame: Uint8Array) => void) | null = null;
  #close: ((event: { readonly code: number; readonly reason: string }) => void) | null = null;
  #closed = false;

  async send(frame: Uint8Array): Promise<void> {
    this.sent.push(Uint8Array.from(frame));
  }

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
    this.emitClose({ code, reason });
  }

  serverClose(code = 4005, reason = "counterpart_offline"): void {
    this.emitClose({ code, reason });
  }

  emitMessage(frame: Uint8Array): void {
    if (!this.#closed) this.#message?.(Uint8Array.from(frame));
  }

  emitClose(event: { readonly code: number; readonly reason: string }): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#close?.(event);
  }
}

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_route_manager_test");
  },
};

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function deviceFixture() {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: NOW - 500,
  };
  return { bundle, privateKey: signing.privateKey };
}

test("Gateway Relay route manager reconnects, restores after restart, refreshes credentials and revokes", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const sockets: ManualRelaySocket[] = [];
  const opened: Array<{ readonly routeId: string; readonly credential: Buffer }> = [];
  const socketFactory: GatewayRelaySocketFactory = {
    async open(input) {
      opened.push({ routeId: input.routeId, credential: Buffer.from(input.credential) });
      const socket = new ManualRelaySocket();
      sockets.push(socket);
      return socket;
    },
  };
  const makeRuntime = (now: () => number) =>
    createMobileGatewayRuntime({
      database,
      masterSecret: MASTER,
      gatewayVersion: "0.1.73-test",
      enabled: true,
      now,
      noiseEngine: unusedNoiseEngine,
      relaySocketFactory: socketFactory,
      relayRetryPolicy: { initialDelayMs: 5, maxDelayMs: 20 },
    });

  let runtime = makeRuntime(() => NOW);
  try {
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "Persistent Route Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [{ kind: "relay", origin: "wss://relay.example.test", routeId: ROUTE_ID }],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent fixture failed");
    await waitFor(() => sockets.length === 1, "initial Gateway Relay join");
    assert.equal(opened[0]?.routeId, ROUTE_ID);
    assert.equal(opened[0]?.credential.byteLength, 32);
    assert.deepEqual(
      runtime.relayAuthorizer({
        connectionId: "gateway-connection",
        role: "gateway",
        routeId: ROUTE_ID,
        credential: opened[0]!.credential,
        remoteAddress: "127.0.0.1",
      }),
      { allowed: true },
    );

    sockets[0]!.serverClose();
    await waitFor(() => sockets.length === 2, "Gateway Relay reconnect after close");
    assert.equal(runtime.relayIngress.ensureRoute(ROUTE_ID) instanceof Promise, true);

    const device = deviceFixture();
    const nonce = Buffer.alloc(32, 7).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: created.value.gatewayId,
      gatewayFingerprint: created.value.gatewayFingerprint,
      intentId: created.value.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: NOW,
    });
    const redeemed = runtime.identityService.redeemPairingRequest({
      requestId: REQUEST_ID,
      bootstrap: created.value.bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "Persistent Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature: crypto.sign(null, transcript, device.privateKey).toString("base64url"),
    });
    assert.equal(redeemed.ok, true);
    const approved = runtime.identityService.approvePairingRequest({
      requestId: REQUEST_ID,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);

    const seed = deriveRelaySeed(pairingCode, created.value.gatewayId, ROUTE_ID);
    const epoch1 = deriveRelayEpochCredential(
      seed,
      created.value.gatewayId,
      ROUTE_ID,
      1,
      "mobile",
    );
    const mobileRequest = {
      connectionId: "mobile-1",
      role: "mobile" as const,
      routeId: ROUTE_ID,
      credential: epoch1,
      remoteAddress: "127.0.0.1",
    };
    assert.deepEqual(runtime.relayAuthorizer(mobileRequest), { allowed: true });

    const refreshed = await runtime.relayCredentials.issueRefresh({
      userId: OWNER,
      deviceId: device.bundle.deviceId,
      routeId: ROUTE_ID,
      knownEpoch: 1,
      operationId: REFRESH_OPERATION,
    });
    assert.equal(refreshed.descriptor.epoch, 2);
    const epoch2 = deriveRelayEpochCredential(
      seed,
      created.value.gatewayId,
      ROUTE_ID,
      2,
      "mobile",
    );
    assert.deepEqual(runtime.relayAuthorizer({ ...mobileRequest, credential: epoch2 }), {
      allowed: true,
    });
    assert.deepEqual(runtime.relayAuthorizer(mobileRequest), { allowed: true });
    assert.deepEqual(runtime.relayCredentials.activeRouteIds(), [ROUTE_ID]);

    const gatewayId = runtime.gateway.gatewayId;
    await runtime.close();
    runtime = makeRuntime(() => NOW);
    await waitFor(() => sockets.length === 3, "Gateway Relay route restore after restart");
    assert.equal(runtime.gateway.gatewayId, gatewayId);
    assert.deepEqual(runtime.relayAuthorizer({ ...mobileRequest, credential: epoch2 }), {
      allowed: true,
    });

    sockets[2]!.serverClose();
    await waitFor(() => sockets.length === 4, "Gateway Relay reconnect after restart close");
    assert.deepEqual(runtime.relayAuthorizer({ ...mobileRequest, credential: epoch2 }), {
      allowed: true,
    });

    const revoked = runtime.identityService.revokeDevice({
      deviceId: device.bundle.deviceId,
      actorUserId: OWNER,
    });
    assert.equal(revoked.ok, true);
    assert.deepEqual(runtime.relayAuthorizer({ ...mobileRequest, credential: epoch2 }), {
      allowed: false,
    });
    assert.deepEqual(runtime.relayCredentials.activeRouteIds(), []);
  } finally {
    await runtime.close();
    database.close();
  }
});
