import assert from "node:assert/strict";
import test from "node:test";
import {
  PushTokenRegistry,
  PushTokenRegistryError,
} from "../src/push/index.js";

const NOW = 1_800_000_000_000;
const DEVICE = "dev:v1:device-one";
const GATEWAY = "gw:v1:gateway-one";
const ROUTE = "route:v1:route-one";

function registration(token: string) {
  return {
    deviceId: DEVICE,
    gatewayId: GATEWAY,
    platform: "android" as const,
    routeId: ROUTE,
    token,
  };
}

test("registration is idempotent and public views never contain the token", () => {
  const registry = new PushTokenRegistry();
  const first = registry.register(registration("fcm-token-1234567890"), NOW);
  const second = registry.register(registration("fcm-token-1234567890"), NOW + 10);
  assert.equal(first.tokenRevision, 1);
  assert.equal(second.tokenRevision, 1);
  assert.equal(JSON.stringify(second).includes("fcm-token-1234567890"), false);
  assert.equal(second.tokenHint, "••••7890");
});

test("rotation advances revision and makes the old token unresolvable", () => {
  const registry = new PushTokenRegistry();
  registry.register(registration("fcm-token-OLD-1234567890"), NOW);
  const rotated = registry.rotate(registration("fcm-token-NEW-1234567890"), NOW + 1);
  assert.equal(rotated.tokenRevision, 2);
  assert.equal(rotated.status, "active");
  assert.equal(
    registry.resolve(DEVICE, GATEWAY, "android", ROUTE)?.token,
    "fcm-token-NEW-1234567890",
  );
});

test("a push token cannot silently bind to two active devices", () => {
  const registry = new PushTokenRegistry();
  const token = "shared-token-1234567890";
  registry.register(registration(token), NOW);
  assert.throws(
    () =>
      registry.register(
        {
          ...registration(token),
          deviceId: "dev:v1:device-two",
        },
        NOW,
      ),
    (error: unknown) =>
      error instanceof PushTokenRegistryError && error.code === "token_already_bound",
  );
});

test("device revocation invalidates all platform bindings and resolves nothing", () => {
  const registry = new PushTokenRegistry();
  registry.register(registration("fcm-token-1234567890"), NOW);
  registry.register(
    {
      ...registration("apns-token-1234567890"),
      platform: "ios",
    },
    NOW,
  );
  const revoked = registry.revokeDevice(DEVICE, NOW + 1);
  assert.equal(revoked.length, 2);
  assert.ok(revoked.every((entry) => entry.status === "revoked"));
  assert.equal(registry.resolve(DEVICE, GATEWAY, "android", ROUTE), null);
  assert.equal(registry.resolve(DEVICE, GATEWAY, "ios", ROUTE), null);
});
