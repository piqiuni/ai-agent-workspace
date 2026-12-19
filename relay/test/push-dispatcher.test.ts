import assert from "node:assert/strict";
import test from "node:test";
import {
  FakePushProvider,
  PushDispatcher,
  PushRateLimiter,
  PushTokenRegistry,
  UnavailablePushProvider,
  type PushDelivery,
} from "../src/push/index.js";

const NOW = 1_800_000_000_000;
const DEVICE = "dev:v1:device-one";
const GATEWAY = "gw:v1:gateway-one";
const ROUTE = "route:v1:route-one";
const TOKEN = "apns-token-1234567890";
const DELIVERY_1 = "delivery_AAAAAAAAAAAAAAA1";
const DELIVERY_2 = "delivery_BBBBBBBBBBBBBBBB2";
const HANDLE_1 = "handle_AAAAAAAAAAAAAAAA1";
const HANDLE_2 = "handle_BBBBBBBBBBBBBBBB2";

function delivery(overrides: Partial<PushDelivery> = {}): PushDelivery {
  return {
    deviceId: DEVICE,
    gatewayId: GATEWAY,
    platform: "ios",
    routeId: ROUTE,
    deliveryId: DELIVERY_1,
    targetHandle: HANDLE_1,
    expiresAt: NOW + 60_000,
    ...overrides,
  };
}

function registeredRegistry(): PushTokenRegistry {
  const registry = new PushTokenRegistry();
  registry.register(
    {
      deviceId: DEVICE,
      gatewayId: GATEWAY,
      platform: "ios",
      routeId: ROUTE,
      token: TOKEN,
    },
    NOW,
  );
  return registry;
}

test("provider receives only the three-field opaque envelope", async () => {
  const provider = new FakePushProvider("apns");
  const dispatcher = new PushDispatcher({
    registry: registeredRegistry(),
    adapters: { apns: provider },
    now: () => NOW,
  });
  const result = await dispatcher.dispatch(delivery());
  assert.equal(result.status, "delivered");
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(Object.keys(provider.calls[0]!.envelope).sort(), [
    "deliveryId",
    "targetHandle",
    "v",
  ]);
  const serialized = JSON.stringify(provider.calls[0]!.envelope);
  for (const sentinel of ["approval", "host-secret", "prompt-secret", "DEVICE"]) {
    assert.equal(serialized.includes(sentinel), false);
  }
});

test("retries only a provider result proven not accepted", async () => {
  const provider = new FakePushProvider("apns");
  provider.enqueue(
    { status: "rejected_before_acceptance", code: "transient", retryable: true },
    { status: "rejected_before_acceptance", code: "transient", retryable: true },
    { status: "accepted", receiptId: "receipt-3" },
  );
  const dispatcher = new PushDispatcher({
    registry: registeredRegistry(),
    adapters: { apns: provider },
    maxAttempts: 3,
    now: () => NOW,
  });
  const result = await dispatcher.dispatch(delivery());
  assert.deepEqual(result, {
    status: "delivered",
    deliveryId: DELIVERY_1,
    attempts: 3,
    receiptId: "receipt-3",
  });
  assert.equal(provider.calls.length, 3);
  assert.deepEqual(provider.calls[0]!.envelope, provider.calls[2]!.envelope);
});

test("ambiguous provider acceptance is never retried", async () => {
  const provider = new FakePushProvider("apns");
  provider.enqueue({ status: "outcome_unknown", code: "timeout_after_send" });
  const dispatcher = new PushDispatcher({
    registry: registeredRegistry(),
    adapters: { apns: provider },
    maxAttempts: 3,
    now: () => NOW,
  });
  const result = await dispatcher.dispatch(delivery());
  assert.equal(result.status, "outcome_unknown");
  assert.equal(provider.calls.length, 1);
});

test("invalid provider token invalidates the binding and blocks later sends", async () => {
  const registry = registeredRegistry();
  const provider = new FakePushProvider("apns");
  provider.enqueue({ status: "invalid_token", code: "bad_token" });
  const dispatcher = new PushDispatcher({
    registry,
    adapters: { apns: provider },
    now: () => NOW,
  });
  const first = await dispatcher.dispatch(delivery());
  assert.equal(first.status, "invalid_device_binding");
  assert.equal(registry.publicView(DEVICE, "ios")?.status, "invalid");
  const second = await dispatcher.dispatch(delivery({ deliveryId: DELIVERY_2 }));
  assert.equal(second.status, "invalid_device_binding");
  assert.equal(provider.calls.length, 1);
});

test("unavailable self-hosted provider does not consume a delivery or token", async () => {
  const provider = new UnavailablePushProvider("apns");
  const registry = registeredRegistry();
  const dispatcher = new PushDispatcher({
    registry,
    adapters: { apns: provider },
    now: () => NOW,
  });
  const result = await dispatcher.dispatch(delivery());
  assert.deepEqual(result, { status: "unavailable", deliveryId: DELIVERY_1 });
  assert.equal(provider.calls.length, 0);
  assert.equal(registry.publicView(DEVICE, "ios")?.status, "active");
});

test("rate limiting stops provider calls and reports a deterministic retry window", async () => {
  const provider = new FakePushProvider("apns");
  const dispatcher = new PushDispatcher({
    registry: registeredRegistry(),
    adapters: { apns: provider },
    rateLimiter: new PushRateLimiter(1, 60_000),
    now: () => NOW,
  });
  assert.equal((await dispatcher.dispatch(delivery())).status, "delivered");
  const limited = await dispatcher.dispatch(delivery({ deliveryId: DELIVERY_2 }));
  assert.deepEqual(limited, {
    status: "rate_limited",
    deliveryId: DELIVERY_2,
    retryAfterMs: 60_000,
  });
  assert.equal(provider.calls.length, 1);
});

test("route or gateway mismatch cannot resolve a registered token", async () => {
  const provider = new FakePushProvider("apns");
  const dispatcher = new PushDispatcher({
    registry: registeredRegistry(),
    adapters: { apns: provider },
    now: () => NOW,
  });
  const result = await dispatcher.dispatch(delivery({ routeId: "route:v1:other" }));
  assert.equal(result.status, "invalid_device_binding");
  assert.equal(provider.calls.length, 0);
});

test("an expired delivery is rejected before token lookup or provider work", async () => {
  const provider = new FakePushProvider("apns");
  const dispatcher = new PushDispatcher({
    registry: registeredRegistry(),
    adapters: { apns: provider },
    now: () => NOW,
  });
  const result = await dispatcher.dispatch(delivery({ expiresAt: NOW }));
  assert.deepEqual(result, { status: "expired", deliveryId: DELIVERY_1 });
  assert.equal(provider.calls.length, 0);
});
