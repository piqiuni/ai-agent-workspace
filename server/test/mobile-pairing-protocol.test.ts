import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ensureMobileIdentitySchema } from "../src/db/mobileIdentitySchema.js";
import {
  deviceKeyFingerprint,
  type DevicePublicBundle,
} from "../src/deviceTranscript.js";
import { MobileIdentityService } from "../src/mobile/identity/service.js";
import { SqliteMobileIdentityRepository } from "../src/mobile/identity/sqliteRepository.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type {
  GatewayPublicBundle,
  MobileGrant,
} from "../src/mobile/identity/types.js";
import {
  gatewayKeyFingerprint,
  hashMobilePairingCode,
} from "../src/mobile/identity/validation.js";
import {
  InMemoryOperationLedger,
  MobileProtocolError,
  createMobileProtocolConnection,
  MobileProtocolRegistry,
  type MobileAuthContext,
} from "../src/mobile/protocol/index.js";
import {
  DatabaseMobilePairingAdapter,
  createEd25519PairingSigner,
  pairingDecisionSigningPayload,
  registerMobilePairingProtocol,
} from "../src/mobile/protocol/pairingAdapter.js";
import { canonicalJson } from "../src/mobile/protocol/fingerprint.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000001";
const REQUEST_UUID = "77777777-7777-4777-8777-777777777777";
const REQUEST_ID = `mpr:v1:${REQUEST_UUID}`;
const OPERATION_ID = "88888888-8888-4888-8888-888888888888";
const HELLO_ID = "11111111-1111-4111-8111-111111111111";

function fixture() {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  ensureMobileIdentitySchema(database);
  const repository = new SqliteMobileIdentityRepository(database);
  let counter = 0;
  const service = new MobileIdentityService({
    repository,
    clock: { now: () => NOW },
    ids: {
      next(kind) {
        counter += 1;
        const suffix = counter.toString(16).padStart(12, "0");
        if (kind === "intent") return `mpi:v1:00000000-0000-4000-8000-${suffix}`;
        if (kind === "request") return `mpr:v1:00000000-0000-4000-8000-${suffix}`;
        return `${kind}:${suffix}`;
      },
    },
    featureEnabled: () => true,
  });
  const gatewaySeed = Buffer.alloc(32, 9);
  const gatewayPrivateKey = crypto.createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      gatewaySeed,
    ]),
    format: "der",
    type: "pkcs8",
  });
  const gatewayPublicKey = crypto
    .createPublicKey(gatewayPrivateKey)
    .export({ format: "jwk" }) as { x: string };
  const encryption = crypto.generateKeyPairSync("x25519");
  const gatewayBundle: GatewayPublicBundle = {
    version: "gateway-public-bundle-v1",
    gatewayId: "gw:v1:11111111-1111-4111-8111-111111111111",
    ed25519PublicKey: gatewayPublicKey.x,
    x25519PublicKey: (
      encryption.publicKey.export({ format: "jwk" }) as { x: string }
    ).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 1,
    createdAt: NOW - 1_000,
  };
  const grants: MobileGrant[] = [
    {
      capability: "sessions.read",
      resource: { kind: "gateway", id: gatewayBundle.gatewayId },
      constraints: {},
    },
  ];
  const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
  const created = service.createPairingIntent({
    userId: OWNER,
    operationId: "66666666-6666-4666-8666-666666666666",
    gatewayDisplayName: "Studio PC",
    gatewayPublicBundle: gatewayBundle,
    routes: [
      {
        kind: "relay",
        origin: "wss://relay.example.com",
        routeId: "route_0123456789abcd",
      },
    ],
    requestedGrants: grants,
    pairingCode,
    ttlMs: 5 * 60_000,
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error("intent fixture failed");
  return {
    service,
    gatewayBundle,
    gatewayPrivateKey,
    pairingCode,
    bootstrap: created.value.bootstrap,
    grants,
  };
}

function deviceFixture(): {
  bundle: DevicePublicBundle;
  privateKey: crypto.KeyObject;
} {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1",
      deviceId: "dev:v1:44444444-4444-4444-8444-444444444444",
      ed25519PublicKey: (
        signing.publicKey.export({ format: "jwk" }) as { x: string }
      ).x,
      x25519PublicKey: (
        encryption.publicKey.export({ format: "jwk" }) as { x: string }
      ).x,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 3,
      createdAt: NOW - 500,
    },
  };
}

function redeemFixture(
  bootstrap: ReturnType<typeof fixture>["bootstrap"],
  device: ReturnType<typeof deviceFixture>,
  grants: MobileGrant[],
) {
  const nonce = Buffer.alloc(32, 7).toString("base64url");
  const transcript = buildMobilePairingTranscript({
    gatewayId: bootstrap.gateway.id,
    gatewayFingerprint: bootstrap.gateway.keyFingerprint,
    intentId: bootstrap.intentId,
    pairingCodeHash: hashMobilePairingCode(bootstrap.pairingCode),
    deviceBundle: device.bundle,
    deviceFingerprint: deviceKeyFingerprint(device.bundle),
    grants,
    nonce,
    issuedAt: NOW,
  });
  return {
    requestId: REQUEST_ID,
    bootstrap,
    devicePublicBundle: device.bundle,
    platform: "android",
    displayLabel: "Test Phone",
    requestedGrants: grants,
    nonce,
    issuedAt: NOW,
    signature: crypto.sign(null, transcript, device.privateKey).toString("base64url"),
  };
}

test("pairing protocol submits over mobile-protocol-v1 and returns a Gateway-signed scoped decision", async () => {
  const setup = fixture();
  const device = deviceFixture();
  const redeem = redeemFixture(setup.bootstrap, device, setup.grants);
  const adapter = new DatabaseMobilePairingAdapter({
    service: setup.service,
    signer: createEd25519PairingSigner(Buffer.alloc(32, 9)),
    now: () => NOW + 1_000,
  });
  const registry = registerMobilePairingProtocol(new MobileProtocolRegistry(), adapter);
  const delivered: unknown[] = [];
  const auth: MobileAuthContext = {
    userId: "mobile-enrollment",
    deviceId: "unpaired",
    grantRevision: "0",
    grants: [],
  };
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => delivered.push(message),
    auth,
    gatewayVersion: "0.1.73-pairing",
    registry,
    operationLedger: new InMemoryOperationLedger({ now: () => NOW + 1_000 }),
    now: () => NOW + 1_000,
  });
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: HELLO_ID,
    protocolVersions: [1],
    client: { platform: "android", appVersion: "0.1.73" },
  });
  await connection.receive({
    v: 1,
    type: "request",
    requestId: "99999999-9999-4999-8999-999999999999",
    method: "pairing.enroll",
    operationId: OPERATION_ID,
    params: redeem,
  });
  const enrollmentReceipt = delivered.find(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "response" &&
      "replyTo" in message &&
      message.replyTo === "99999999-9999-4999-8999-999999999999",
  ) as {
    ok: boolean;
    result: { state: string; resultRef: { kind: string; id: string } };
  };
  assert.equal(enrollmentReceipt.ok, true);
  assert.equal(enrollmentReceipt.result.state, "accepted");
  assert.deepEqual(enrollmentReceipt.result.resultRef, {
    kind: "mobile-pairing-request",
    id: REQUEST_ID,
  });

  const pending = await adapter.status({
    requestId: REQUEST_ID,
    deviceId: device.bundle.deviceId,
    gatewayId: setup.bootstrap.gateway.id,
    bootstrap: setup.bootstrap,
  });
  assert.deepEqual(pending, { status: "pending" });

  const approved = setup.service.approvePairingRequest({
    requestId: REQUEST_ID,
    actorUserId: OWNER,
    approvedGrants: setup.grants,
  });
  assert.equal(approved.ok, true);
  await connection.receive({
    v: 1,
    type: "request",
    requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    method: "pairing.status",
    params: {
      requestId: REQUEST_ID,
      deviceId: device.bundle.deviceId,
      gatewayId: setup.bootstrap.gateway.id,
      bootstrap: setup.bootstrap,
    },
  });
  const statusResponse = delivered.find(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      "type" in message &&
      message.type === "response" &&
      "replyTo" in message &&
      message.replyTo === "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  ) as {
    ok: boolean;
    result: {
      status: string;
      decision: Record<string, unknown>;
      signature: string;
    };
  };
  assert.equal(statusResponse.ok, true);
  const decisionResult = statusResponse.result as {
    status: string;
    decision: Record<string, unknown>;
    signature: string;
  };
  assert.equal(decisionResult.status, "approved");
  assert.equal(decisionResult.decision.requestId, REQUEST_ID);
  assert.equal(
    decisionResult.decision.bootstrapDigest,
    crypto
      .createHash("sha256")
      .update(canonicalJson(JSON.parse(JSON.stringify(setup.bootstrap))), "utf8")
      .digest("hex"),
  );
  assert.equal(decisionResult.decision.deviceId, device.bundle.deviceId);
  assert.equal(decisionResult.decision.deviceKeyEpoch, 3);
  assert.equal(decisionResult.decision.grantRevision, 1);
  assert.match(String(decisionResult.decision.capabilitySetDigest), /^[0-9a-f]{64}$/);
  assert.deepEqual(decisionResult.decision.approvedGrants, setup.grants);
  assert.deepEqual(decisionResult.decision.approvedRoutes, setup.bootstrap.routes);
  const gatewayPublic = crypto.createPublicKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: setup.gatewayBundle.ed25519PublicKey,
    },
    format: "jwk",
  });
  assert.equal(
    crypto.verify(
      null,
      pairingDecisionSigningPayload(decisionResult.decision),
      gatewayPublic,
      Buffer.from(decisionResult.signature, "base64url"),
    ),
    true,
  );

  await assert.rejects(
    adapter.status({
      requestId: REQUEST_ID,
      deviceId: "dev:v1:55555555-5555-4555-8555-555555555555",
      gatewayId: setup.bootstrap.gateway.id,
      bootstrap: setup.bootstrap,
    }),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "not_found",
  );
  const mismatchedBootstrap = JSON.parse(JSON.stringify(setup.bootstrap)) as Record<string, unknown>;
  mismatchedBootstrap.intentId = "mpi:v1:99999999-9999-4999-8999-999999999999";
  await assert.rejects(
    adapter.status({
      requestId: REQUEST_ID,
      deviceId: device.bundle.deviceId,
      gatewayId: setup.bootstrap.gateway.id,
      bootstrap: mismatchedBootstrap,
    }),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "invalid_params",
  );
  const extendedBootstrap = JSON.parse(JSON.stringify(setup.bootstrap)) as Record<string, unknown>;
  extendedBootstrap.expiresAt = Number(extendedBootstrap.expiresAt) + 60_000;
  await assert.rejects(
    adapter.status({
      requestId: REQUEST_ID,
      deviceId: device.bundle.deviceId,
      gatewayId: setup.bootstrap.gateway.id,
      bootstrap: extendedBootstrap,
    }),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "invalid_params",
  );

  const revokedDevice = setup.service.revokeDevice({
    deviceId: device.bundle.deviceId,
    actorUserId: OWNER,
    operationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  });
  assert.equal(revokedDevice.ok, true);
  const revoked = await adapter.status({
    requestId: REQUEST_ID,
    deviceId: device.bundle.deviceId,
    gatewayId: setup.bootstrap.gateway.id,
    bootstrap: setup.bootstrap,
  }) as {
    status: string;
    decision: Record<string, unknown>;
    signature: string;
  };
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.decision.status, "revoked");
  assert.equal("approvedGrants" in revoked.decision, false);
  assert.equal(
    crypto.verify(
      null,
      pairingDecisionSigningPayload(revoked.decision),
      gatewayPublic,
      Buffer.from(revoked.signature, "base64url"),
    ),
    true,
  );
});
