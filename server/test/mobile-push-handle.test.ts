import assert from "node:assert/strict";
import test from "node:test";
import {
  OpaqueTargetHandleRegistry,
} from "../src/mobile/push/index.js";

const NOW = 1_800_000_000_000;
const USER = "user:test-one";
const GATEWAY = "gw:v1:gateway-one";
const DEVICE = "dev:v1:device-one";

function registry(): OpaqueTargetHandleRegistry {
  let counter = 0;
  return new OpaqueTargetHandleRegistry(() =>
    `opaque_${String(++counter).padStart(25, "Z")}`,
  );
}

test("handle is random-opaque, bound to device/gateway/user and expires", () => {
  const handles = registry();
  const handle = handles.create({
    userId: USER,
    gatewayId: GATEWAY,
    deviceId: DEVICE,
    source: { kind: "approval", hostId: "host:pwsh", requestId: "secret-request" },
    target: { kind: "inbox_item", id: "secret-inbox" },
    now: NOW,
    ttlMs: 10_000,
  });
  assert.equal(/^[A-Za-z0-9_-]{32,96}$/.test(handle), true);
  assert.equal(handle.includes("secret"), false);
  assert.deepEqual(
    handles.resolve(handle, { userId: USER, gatewayId: GATEWAY, deviceId: DEVICE }, NOW),
    { status: "resolved", target: { kind: "inbox_item", id: "secret-inbox" } },
  );
  assert.equal(
    handles.resolve(handle, { userId: USER, gatewayId: GATEWAY, deviceId: "dev:v1:other" }, NOW)
      .status,
    "not_found",
  );
  assert.equal(
    handles.resolve(handle, { userId: USER, gatewayId: GATEWAY, deviceId: DEVICE }, NOW + 10_000)
      .status,
    "expired",
  );
});

test("device revocation removes all handles and collisions are not accepted", () => {
  let call = 0;
  const handles = new OpaqueTargetHandleRegistry(() => {
    call += 1;
    return call === 1 ? "A".repeat(24) : `opaque_${String(call).padStart(25, "B")}`;
  });
  const base = {
    userId: USER,
    gatewayId: GATEWAY,
    deviceId: DEVICE,
    source: { kind: "unknown" as const, operationId: "operation:one" },
    target: { kind: "session" as const, id: "session:one" },
    now: NOW,
  };
  const first = handles.create(base);
  const second = handles.create(base);
  assert.notEqual(first, second);
  assert.equal(handles.revokeDevice(DEVICE), 2);
  assert.equal(handles.size(), 0);
});
