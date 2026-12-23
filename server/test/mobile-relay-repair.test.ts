import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { MobileRelayCredentialService } from "../src/mobile/relay/credentialService.js";
import { ensureMobileRelayCredentialSchema } from "../src/mobile/relay/schema.js";

const NOW = 1_800_000_000_000;
const GATEWAY_ID = "gw:v1:11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "dev:v1:22222222-2222-4222-8222-222222222222";
const USER_ID = "64b000000000000000000001";
const ROUTE = {
  kind: "relay" as const,
  origin: "wss://relay.example.test",
  routeId: "route_relay_repair_1234",
};

test("re-pairing the same device and Relay route replaces its bootstrap credential", () => {
  const database = new DatabaseSync(":memory:");
  ensureMobileRelayCredentialSchema(database);
  const service = new MobileRelayCredentialService({
    database,
    masterSecret: Buffer.alloc(32, 7),
    gatewayId: GATEWAY_ID,
    signer: { sign: async () => "s".repeat(86) },
    now: () => NOW,
  });
  const pairingCode = Buffer.alloc(32, 0x41).toString("base64url");
  service.provisionIntent({
    intentId: "intent:v1:11111111-1111-4111-8111-111111111111",
    userId: USER_ID,
    gatewayId: GATEWAY_ID,
    routes: [ROUTE],
    pairingCode,
    expiresAt: NOW + 60_000,
    bootstrapDigest: "a".repeat(64),
    now: NOW,
  });
  service.activateDevice({
    intentId: "intent:v1:11111111-1111-4111-8111-111111111111",
    userId: USER_ID,
    deviceId: DEVICE_ID,
    gatewayId: GATEWAY_ID,
    routes: [ROUTE],
    now: NOW,
  });
  service.revokeDevice(DEVICE_ID, USER_ID);
  service.provisionIntent({
    intentId: "intent:v1:33333333-3333-4333-8333-333333333333",
    userId: USER_ID,
    gatewayId: GATEWAY_ID,
    routes: [ROUTE],
    pairingCode: Buffer.alloc(32, 0x42).toString("base64url"),
    expiresAt: NOW + 120_000,
    bootstrapDigest: "b".repeat(64),
    now: NOW + 1_000,
  });
  service.activateDevice({
    intentId: "intent:v1:33333333-3333-4333-8333-333333333333",
    userId: USER_ID,
    deviceId: DEVICE_ID,
    gatewayId: GATEWAY_ID,
    routes: [ROUTE],
    now: NOW + 1_000,
  });
  const row = database.prepare(
    `SELECT bootstrap_digest, revoked_at, short_epoch
     FROM mobile_relay_credentials WHERE device_id = ? AND route_id = ?`,
  ).get(DEVICE_ID, ROUTE.routeId) as {
    readonly bootstrap_digest?: string;
    readonly revoked_at?: number | null;
    readonly short_epoch?: number;
  } | undefined;
  assert.equal(row?.bootstrap_digest, "b".repeat(64));
  assert.equal(row?.revoked_at, null);
  assert.equal(row?.short_epoch, 1);
  assert.equal(service.describeDevice(DEVICE_ID, GATEWAY_ID).length, 1);
  database.close();
});
