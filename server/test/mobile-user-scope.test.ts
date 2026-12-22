import assert from "node:assert/strict";
import test from "node:test";

import type { ProtocolMessage, Welcome } from "@sovrel/mobile-contracts";
import { validateWelcome } from "@sovrel/mobile-contracts";
import {
  InMemoryOperationLedger,
  MobileProtocolRegistry,
  createMobileProtocolConnection,
  opaqueMobileUserScope,
} from "../src/mobile/protocol/index.js";

async function welcomeFor(input: {
  readonly gatewayId: string;
  readonly userId: string;
  readonly deviceId?: string;
  readonly connectionId?: string;
}): Promise<Welcome> {
  const delivered: ProtocolMessage[] = [];
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => {
      delivered.push(message);
    },
    auth: {
      userId: input.userId,
      deviceId: input.deviceId ?? "device-1",
      grantRevision: "1",
      grants: [],
    },
    gatewayId: input.gatewayId,
    gatewayVersion: "0.1.73",
    registry: new MobileProtocolRegistry(),
    operationLedger: new InMemoryOperationLedger(),
    connectionId: input.connectionId ?? "11111111-1111-4111-8111-111111111111",
    connectionEpoch: "epoch-1",
  });
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: "22222222-2222-4222-8222-222222222222",
    protocolVersions: [1],
    client: { platform: "android", appVersion: "0.1.73" },
  });
  const welcome = delivered.find(
    (message): message is Welcome => message.type === "welcome",
  );
  assert.ok(welcome);
  assert.equal(validateWelcome(welcome).ok, true);
  return welcome;
}

function userScope(welcome: Welcome): string {
  const extension = welcome.extensions?.["sovrel.cache"];
  assert.ok(extension);
  const value = extension as { readonly userScope?: unknown };
  assert.equal(typeof value.userScope, "string");
  return value.userScope as string;
}

test("Welcome exposes a stable opaque authenticated user scope for trusted cache partitions", async () => {
  const gatewayId = "gw:v1:11111111-1111-4111-8111-111111111111";
  const userId = "64b000000000000000000001";
  const first = userScope(await welcomeFor({ gatewayId, userId }));
  const repaired = userScope(await welcomeFor({
    gatewayId,
    userId,
    deviceId: "device-2",
    connectionId: "33333333-3333-4333-8333-333333333333",
  }));
  assert.match(first, /^usr:v1:[0-9a-f]{64}$/);
  assert.equal(first, repaired);
  assert.equal(first, opaqueMobileUserScope(gatewayId, userId));
  assert.equal(first.includes(userId), false);
  assert.equal(first.includes("64b000000000000000000001"), false);
});

test("reassigned devices and cross-user/cross-gateway pairing get distinct user scopes", async () => {
  const gatewayId = "gw:v1:11111111-1111-4111-8111-111111111111";
  const otherGateway = "gw:v1:44444444-4444-4444-8444-444444444444";
  const original = userScope(await welcomeFor({ gatewayId, userId: "user-a" }));
  const reassigned = userScope(await welcomeFor({ gatewayId, userId: "user-b" }));
  const otherGatewayScope = userScope(await welcomeFor({
    gatewayId: otherGateway,
    userId: "user-a",
  }));
  assert.notEqual(original, reassigned);
  assert.notEqual(original, otherGatewayScope);
});
