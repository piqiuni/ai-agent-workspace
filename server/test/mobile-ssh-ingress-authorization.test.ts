import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { BINARY_TRANSFER_FRAME_HEADER_BYTES } from "@sovrel/mobile-contracts";

import { deviceKeyFingerprint } from "../src/deviceTranscript.js";
import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant, MobileRoute } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  createSshDirectProtocolIngress,
  ensureSshAuthorizedKeySchema,
  ensureSshDirectBindingSchema,
  sshAuthorizedKeyRouteId,
} from "../src/mobile/ssh/index.js";
import {
  deviceFixture,
  makeSshPolicy,
  PseudoNoiseClient,
  pseudoNoiseEngine,
} from "./mobile-ssh-provisioning-test-helpers.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:88888888-8888-4888-8888-888888888888";
const MASTER = Buffer.alloc(32, 9);
const MOBILE_PORT = 19_447;
const HTTP_PORT = 8_607;
const ROUTE: Extract<MobileRoute, { readonly kind: "ssh" }> = {
  kind: "ssh",
  host: "win-gw.example.test",
  port: 22_222,
  username: "sovrel-mobile-test",
  hostKeyFingerprint: `SHA256:${"A".repeat(43)}`,
  mobileProtocolPort: MOBILE_PORT,
};

test("a binary protocol authorization error emits terminal 4012 and runs SSH cleanup", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ingress-auth-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
    gatewayHttpPort: HTTP_PORT,
    sshMobileProtocolPort: MOBILE_PORT,
  });
  const policy = makeSshPolicy(ROUTE, HTTP_PORT, NOW);
  ensureSshDirectBindingSchema(database);
  ensureSshAuthorizedKeySchema(database);
  let revocations = 0;
  const ingress = createSshDirectProtocolIngress(runtime, {
    database,
    gatewayHttpPort: HTTP_PORT,
    policy,
    port: MOBILE_PORT,
    handshakeTimeoutMs: 1_000,
    revalidateIntervalMs: 60_000,
    onAuthorizationRevoked: () => {
      revocations += 1;
    },
  });
  let client: PseudoNoiseClient | null = null;
  try {
    await ingress.listen();
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x44).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "Ingress Auth Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [ROUTE],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture(NOW);
    const nonce = Buffer.alloc(32, 0x12).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: NOW,
    });
    const signature = crypto.sign(null, transcript, device.privateKey).toString("base64url");
    const redeemed = runtime.identityService.redeemPairingRequest({
      requestId: REQUEST_ID,
      bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "Ingress Auth Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature,
    });
    assert.equal(redeemed.ok, true);
    const approved = runtime.identityService.approvePairingRequest({
      requestId: REQUEST_ID,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);

    database.prepare(
      `INSERT INTO mobile_ssh_pairing_bindings (
        device_id, intent_id, user_id, gateway_id, bootstrap_digest,
        host_key_fingerprint, mobile_protocol_port, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      device.bundle.deviceId,
      bootstrap.intentId,
      OWNER,
      runtime.gateway.gatewayId,
      bootstrapDigest,
      ROUTE.hostKeyFingerprint,
      MOBILE_PORT,
      NOW,
    );
    database.prepare(
      `INSERT INTO mobile_ssh_authorized_keys (
        gateway_id, device_id, user_id, intent_id, bootstrap_digest,
        route_id, route_handle, key_handle, key_fingerprint, public_key,
        route_json, status, removal_reason, created_at, updated_at, removed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)`,
    ).run(
      runtime.gateway.gatewayId,
      device.bundle.deviceId,
      OWNER,
      bootstrap.intentId,
      bootstrapDigest,
      sshAuthorizedKeyRouteId(ROUTE, policy),
      "sshroute:v1:11111111-1111-4111-8111-111111111111",
      "sshkey:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      `SHA256:${"B".repeat(43)}`,
      `ssh-ed25519 ${"A".repeat(68)}`,
      JSON.stringify(ROUTE),
      NOW,
      NOW,
    );

    const originalCreate = runtime.createProtocolConnection.bind(runtime);
    runtime.createProtocolConnection = (input) => {
      const connection = originalCreate(input);
      return Object.assign(connection, {
        async receiveBinary() {
          throw {
            code: "authorization_revoked",
            messageKey: "mobile.error.authorization_revoked",
            safeToRetrySameOperation: false,
          };
        },
      });
    };

    const binding = {
      protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
      protocolVersion: 1 as const,
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      gatewayKeyEpoch: runtime.gateway.keyEpoch,
      deviceKeyEpoch: device.bundle.keyEpoch,
      capabilitySetDigest: Uint8Array.from(
        Buffer.from(mobileGrantSetDigest(grants), "hex"),
      ),
      route: ROUTE,
      bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
      connectionNonce: crypto.randomBytes(32),
    };
    client = await PseudoNoiseClient.connect(MOBILE_PORT, binding, device.bundle);
    await client.hello();
    const frame = new Uint8Array(BINARY_TRANSFER_FRAME_HEADER_BYTES);
    frame[0] = 1;
    frame[1] = 1;
    client.sendPlaintext(frame);
    const terminal = await client.receive();
    assert.deepEqual(terminal, {
      v: 1,
      type: "terminal",
      reason: "authorization_revoked",
      closeCode: 4012,
      messageKey: "mobile.error.authorization_revoked",
      safeToRetrySameOperation: false,
    });
    await client.waitClosed();
    assert.equal(revocations, 1);
  } finally {
    await client?.closeAndWait().catch(() => {});
    await ingress.close();
    await runtime.close();
    database.close();
  }
});

test("revoking the device during message 1 blocks message 2 in the same decrypted Noise frame", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-ingress-auth-midframe-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: pseudoNoiseEngine,
    gatewayHttpPort: HTTP_PORT,
    sshMobileProtocolPort: MOBILE_PORT,
  });
  const policy = makeSshPolicy(ROUTE, HTTP_PORT, NOW);
  ensureSshDirectBindingSchema(database);
  ensureSshAuthorizedKeySchema(database);
  let revocations = 0;
  const ingress = createSshDirectProtocolIngress(runtime, {
    database,
    gatewayHttpPort: HTTP_PORT,
    policy,
    port: MOBILE_PORT,
    handshakeTimeoutMs: 1_000,
    revalidateIntervalMs: 60_000,
    onAuthorizationRevoked: () => {
      revocations += 1;
    },
  });
  let client: PseudoNoiseClient | null = null;
  try {
    await ingress.listen();
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x55).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "Ingress Midframe Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [ROUTE],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent failed");
    const bootstrap = created.value.bootstrap;
    const bootstrapDigest = mobilePairingBootstrapDigest(bootstrap);
    const device = deviceFixture(NOW);
    const nonce = Buffer.alloc(32, 0x23).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: bootstrap.gateway.id,
      gatewayFingerprint: bootstrap.gateway.keyFingerprint,
      intentId: bootstrap.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: NOW,
    });
    const signature = crypto.sign(null, transcript, device.privateKey).toString("base64url");
    const requestId = "mpr:v1:99999999-9999-4999-8999-999999999999";
    const redeemed = runtime.identityService.redeemPairingRequest({
      requestId,
      bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "Ingress Midframe Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: NOW,
      signature,
    });
    assert.equal(redeemed.ok, true);
    const approved = runtime.identityService.approvePairingRequest({
      requestId,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);

    database.prepare(
      `INSERT INTO mobile_ssh_pairing_bindings (
        device_id, intent_id, user_id, gateway_id, bootstrap_digest,
        host_key_fingerprint, mobile_protocol_port, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      device.bundle.deviceId,
      bootstrap.intentId,
      OWNER,
      runtime.gateway.gatewayId,
      bootstrapDigest,
      ROUTE.hostKeyFingerprint,
      MOBILE_PORT,
      NOW,
    );
    database.prepare(
      `INSERT INTO mobile_ssh_authorized_keys (
        gateway_id, device_id, user_id, intent_id, bootstrap_digest,
        route_id, route_handle, key_handle, key_fingerprint, public_key,
        route_json, status, removal_reason, created_at, updated_at, removed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, NULL)`,
    ).run(
      runtime.gateway.gatewayId,
      device.bundle.deviceId,
      OWNER,
      bootstrap.intentId,
      bootstrapDigest,
      sshAuthorizedKeyRouteId(ROUTE, policy),
      "sshroute:v1:22222222-2222-4222-8222-222222222222",
      "sshkey:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      `SHA256:${"C".repeat(43)}`,
      `ssh-ed25519 ${"B".repeat(68)}`,
      JSON.stringify(ROUTE),
      NOW,
      NOW,
    );

    const reqId1 = "33333333-3333-4333-8333-333333333331";
    const reqId2 = "33333333-3333-4333-8333-333333333332";
    const receivedRequestIds: string[] = [];
    const originalCreate = runtime.createProtocolConnection.bind(runtime);
    runtime.createProtocolConnection = (input) => {
      const connection = originalCreate(input);
      const originalReceive = connection.receive.bind(connection);
      return Object.assign(connection, {
        async receive(raw: unknown) {
          const msg = raw as { type?: string; requestId?: string };
          if (msg.type === "request" && typeof msg.requestId === "string") {
            receivedRequestIds.push(msg.requestId);
          }
          await originalReceive(raw);
          if (msg.requestId === reqId1) {
            const revoked = runtime.identityService.revokeDevice({
              actorUserId: OWNER,
              deviceId: device.bundle.deviceId,
              reason: "revoked_mid_frame",
            });
            assert.equal(revoked.ok, true);
          }
        },
      });
    };

    const binding = {
      protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s" as const,
      protocolVersion: 1 as const,
      gatewayId: runtime.gateway.gatewayId,
      deviceId: device.bundle.deviceId,
      gatewayKeyEpoch: runtime.gateway.keyEpoch,
      deviceKeyEpoch: device.bundle.keyEpoch,
      capabilitySetDigest: Uint8Array.from(
        Buffer.from(mobileGrantSetDigest(grants), "hex"),
      ),
      route: ROUTE,
      bootstrapDigest: Uint8Array.from(Buffer.from(bootstrapDigest, "hex")),
      connectionNonce: crypto.randomBytes(32),
    };
    const frameJson = (payload: Record<string, unknown>): Buffer => {
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.byteLength, 0);
      return Buffer.concat([header, body]);
    };

    client = await PseudoNoiseClient.connect(MOBILE_PORT, binding, device.bundle);
    await client.hello();
    const combined = Buffer.concat([
      frameJson({ v: 1, type: "request", requestId: reqId1, method: "capability.list", params: {} }),
      frameJson({ v: 1, type: "request", requestId: reqId2, method: "capability.list", params: {} }),
    ]);
    client.sendPlaintext(combined);
    const firstResponse = await client.receive();
    assert.equal(firstResponse.type, "response");
    if (firstResponse.type === "response") {
      assert.equal(firstResponse.replyTo, reqId1);
    }
    const terminal = await client.receive();
    assert.equal(terminal.type, "terminal");
    if (terminal.type === "terminal") {
      assert.equal(terminal.closeCode, 4012);
    }
    await client.waitClosed();
    assert.deepEqual(receivedRequestIds, [reqId1]);
    assert.equal(revocations, 1);
  } finally {
    await client?.closeAndWait().catch(() => {});
    await ingress.close();
    await runtime.close();
    database.close();
  }
});
