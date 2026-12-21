import assert from "node:assert/strict";
import test from "node:test";
import {
  AttentionPushOutbox,
  OpaqueTargetHandleRegistry,
  type PushDirectoryTarget,
  type PushTargetDirectory,
} from "../src/mobile/push/index.js";

const NOW = 1_800_000_000_000;
const USER = "user:test-one";
const GATEWAY = "gw:v1:gateway-one";
const DEVICE_A = "dev:v1:device-one";
const DEVICE_B = "dev:v1:device-two";
const ROUTE = "route:v1:route-one";

const directory: PushTargetDirectory = {
  listTargets(gatewayId: string): readonly PushDirectoryTarget[] {
    if (gatewayId !== GATEWAY) return [];
    return [
      {
        userId: USER,
        deviceId: DEVICE_A,
        gatewayId: GATEWAY,
        platform: "ios",
        routeId: ROUTE,
      },
      {
        userId: USER,
        deviceId: DEVICE_B,
        gatewayId: GATEWAY,
        platform: "android",
        routeId: ROUTE,
      },
    ];
  },
};

function deterministicHandles(): OpaqueTargetHandleRegistry {
  let counter = 0;
  return new OpaqueTargetHandleRegistry((size) => {
    assert.equal(size, 24);
    counter += 1;
    return `handle_${String(counter).padStart(25, "A")}`;
  });
}

function deterministicOutbox(options: Partial<ConstructorParameters<typeof AttentionPushOutbox>[0]> = {}) {
  let delivery = 0;
  return new AttentionPushOutbox({
    directory,
    handles: deterministicHandles(),
    now: () => NOW,
    makeDeliveryId: () => `delivery:v1:${String(++delivery).padStart(4, "0")}`,
    ...options,
  });
}

test("stable dedupe key makes duplicate enqueue idempotent and conflicts on changed target", () => {
  const outbox = deterministicOutbox();
  const input = {
    userId: USER,
    gatewayId: GATEWAY,
    source: { kind: "approval" as const, hostId: "host:pwsh", requestId: "request:approval-1" },
    target: { kind: "inbox_item" as const, id: "inbox:item-1" },
    ttlMs: 60_000,
  };
  const first = outbox.enqueue(input, NOW);
  assert.equal(first.status, "enqueued");
  if (first.status !== "enqueued") return;
  const second = outbox.enqueue(input, NOW + 10);
  assert.deepEqual(second, {
    status: "duplicate",
    dedupeKey: first.dedupeKey,
    deliveryIds: first.deliveryIds,
  });
  const changed = outbox.enqueue(
    { ...input, target: { kind: "inbox_item", id: "inbox:item-2" } },
    NOW + 10,
  );
  assert.equal(changed.status, "conflict");
  assert.equal(outbox.eventCount(), 1);
  assert.equal(outbox.queuedDeliveryCount(), 2);
});

test("coalescing updates only queued generic delivery and revokes its old handle", () => {
  const outbox = deterministicOutbox();
  const first = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: {
        kind: "completion",
        hostId: "host:pwsh",
        sessionId: "session:alpha",
        turnId: "turn:first",
      },
      target: { kind: "session", id: "session:alpha" },
      ttlMs: 60_000,
    },
    NOW,
  );
  assert.equal(first.status, "enqueued");
  if (first.status !== "enqueued") return;
  const original = outbox.getDelivery(first.deliveryIds[0]!);
  assert.ok(original);
  assert.equal(
    outbox.handles.resolve(
      original.targetHandle,
      { userId: USER, gatewayId: GATEWAY, deviceId: DEVICE_A },
      NOW,
    ).status,
    "resolved",
  );

  const second = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: {
        kind: "completion",
        hostId: "host:pwsh",
        sessionId: "session:alpha",
        turnId: "turn:second",
      },
      target: { kind: "session", id: "session:alpha" },
      ttlMs: 90_000,
    },
    NOW + 20,
  );
  assert.equal(second.status, "enqueued");
  if (second.status !== "enqueued") return;
  assert.equal(second.coalescedDeliveries, 2);
  assert.deepEqual(second.deliveryIds, first.deliveryIds);
  const updated = outbox.getDelivery(first.deliveryIds[0]!);
  assert.ok(updated);
  assert.notEqual(updated.targetHandle, original.targetHandle);
  assert.equal(updated.coalescedCount, 1);
  assert.equal(
    outbox.handles.resolve(
      original.targetHandle,
      { userId: USER, gatewayId: GATEWAY, deviceId: DEVICE_A },
      NOW + 20,
    ).status,
    "not_found",
  );
  assert.equal(
    outbox.handles.resolve(
      updated.targetHandle,
      { userId: USER, gatewayId: GATEWAY, deviceId: DEVICE_A },
      NOW + 20,
    ).status,
    "resolved",
  );
});

test("queued delivery limit is bounded per device and leaves business inbox untouched", () => {
  const outbox = deterministicOutbox({ maxQueuedPerDevice: 1 });
  const first = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: { kind: "approval", hostId: "host:pwsh", requestId: "request:one" },
      target: { kind: "inbox_item", id: "inbox:item-1" },
    },
    NOW,
  );
  assert.equal(first.status, "enqueued");
  const second = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: { kind: "approval", hostId: "host:pwsh", requestId: "request:two" },
      target: { kind: "inbox_item", id: "inbox:item-2" },
    },
    NOW + 1,
  );
  assert.equal(second.status, "rate_limited");
  assert.equal(outbox.queuedDeliveryCount(), 2);
  assert.equal(outbox.eventCount(), 2);
});

test("claim contains no business identity and retry/unknown transitions are fail-closed", () => {
  const outbox = deterministicOutbox();
  const result = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: { kind: "approval", hostId: "host:pwsh", requestId: "sentinel-request" },
      target: { kind: "inbox_item", id: "sentinel-inbox-id" },
      ttlMs: 60_000,
    },
    NOW,
  );
  assert.equal(result.status, "enqueued");
  if (result.status !== "enqueued") return;

  const firstClaim = outbox.claimDue(10, NOW);
  assert.equal(firstClaim.length, 2);
  const serialized = JSON.stringify(firstClaim);
  assert.equal(serialized.includes("sentinel-request"), false);
  assert.equal(serialized.includes("sentinel-inbox-id"), false);
  assert.equal(serialized.includes("approval"), false);
  const deliveryId = firstClaim[0]!.deliveryId;

  const retried = outbox.acknowledge(
    deliveryId,
    {
      status: "rejected_before_acceptance",
      retryable: true,
      retryAfterMs: 5_000,
    },
    NOW + 10,
  );
  assert.equal(retried?.state, "queued");
  assert.equal(outbox.claimDue(10, NOW + 4_999).length, 0);
  const retryClaim = outbox.claimDue(10, NOW + 5_010);
  assert.equal(retryClaim.length, 1);
  assert.equal(retryClaim[0]!.deliveryId, deliveryId);
  const unknown = outbox.acknowledge(
    deliveryId,
    { status: "outcome_unknown" },
    NOW + 5_011,
  );
  assert.equal(unknown?.state, "outcome_unknown");
  assert.equal(outbox.claimDue(10, NOW + 60_000).length, 0);
});

test("expired deliveries never claim and are pruned after retention", () => {
  const outbox = deterministicOutbox({ retentionMs: 1_000 });
  const result = outbox.enqueue(
    {
      userId: USER,
      gatewayId: GATEWAY,
      source: { kind: "unknown", operationId: "operation:one" },
      target: { kind: "inbox_item", id: "inbox:item-1" },
      ttlMs: 1_000,
    },
    NOW,
  );
  assert.equal(result.status, "enqueued");
  if (result.status !== "enqueued") return;
  assert.equal(outbox.claimDue(10, NOW + 1_000).length, 0);
  assert.equal(outbox.getDelivery(result.deliveryIds[0]!)?.state, "expired");
  outbox.prune(NOW + 2_000);
  assert.equal(outbox.getDelivery(result.deliveryIds[0]!), null);
  assert.equal(outbox.eventCount(), 0);
});
