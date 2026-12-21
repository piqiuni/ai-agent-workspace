import assert from "node:assert/strict";
import test from "node:test";
import {
  RELAY_MAX_CONTROL_BYTES,
  RelayFrameType,
  RelayProtocolError,
  decodeAcceptedFrame,
  decodeJoinFrame,
  encodeAcceptedFrame,
  encodeJoinFrame,
  isValidRelayRouteId,
} from "../src/protocol.js";

const ROUTE = "route_abcdefghijklmnop";
const CREDENTIAL = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");

function assertProtocolCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof RelayProtocolError);
    assert.equal(error.code, code);
    return true;
  });
}

test("join frame round-trips exact opaque credential bytes", () => {
  const frame = encodeJoinFrame("gateway", ROUTE, CREDENTIAL);
  const decoded = decodeJoinFrame(frame);
  assert.equal(decoded.role, "gateway");
  assert.equal(decoded.routeId, ROUTE);
  assert.deepEqual(decoded.credential, CREDENTIAL);
});

test("accepted frame round-trips limits and connection identity", () => {
  const frame = encodeAcceptedFrame({
    role: "mobile",
    connectionId: "8b60e2ff-43d2-4fd5-ab61-d62d9897e3fb",
    maxFrameBytes: 1024 * 1024,
    maxQueuedBytes: 8 * 1024 * 1024,
  });
  assert.deepEqual(decodeAcceptedFrame(frame), {
    role: "mobile",
    connectionId: "8b60e2ff-43d2-4fd5-ab61-d62d9897e3fb",
    maxFrameBytes: 1024 * 1024,
    maxQueuedBytes: 8 * 1024 * 1024,
  });
});

test("route ids are opaque high-entropy identifiers with a strict alphabet", () => {
  assert.equal(isValidRelayRouteId(ROUTE), true);
  assert.equal(isValidRelayRouteId("short"), false);
  assert.equal(isValidRelayRouteId("route with spaces!123"), false);
  assert.equal(isValidRelayRouteId("r".repeat(129)), false);
});

test("malformed and ambiguous join frames fail closed", () => {
  const valid = encodeJoinFrame("mobile", ROUTE, CREDENTIAL);

  const wrongMagic = Buffer.from(valid);
  wrongMagic.write("BAD!", 0, "ascii");
  assertProtocolCode(() => decodeJoinFrame(wrongMagic), "magic_invalid");

  const wrongType = Buffer.from(valid);
  wrongType.writeUInt8(RelayFrameType.Accepted, 4);
  assertProtocolCode(() => decodeJoinFrame(wrongType), "type_invalid");

  const wrongRole = Buffer.from(valid);
  wrongRole.writeUInt8(99, 5);
  assertProtocolCode(() => decodeJoinFrame(wrongRole), "role_invalid");

  const flags = Buffer.from(valid);
  flags.writeUInt16BE(1, 6);
  assertProtocolCode(() => decodeJoinFrame(flags), "flags_invalid");

  const trailing = Buffer.concat([valid, Buffer.from([0])]);
  assertProtocolCode(() => decodeJoinFrame(trailing), "trailing_bytes");

  const truncated = valid.subarray(0, valid.byteLength - 1);
  assertProtocolCode(() => decodeJoinFrame(truncated), "payload_length_invalid");

  assertProtocolCode(
    () => decodeJoinFrame(Buffer.alloc(RELAY_MAX_CONTROL_BYTES + 1)),
    "control_too_large",
  );
});

test("invalid lengths are rejected before allocating or returning credentials", () => {
  const routeTooShort = Buffer.from(
    encodeJoinFrame("gateway", ROUTE, CREDENTIAL),
  );
  routeTooShort.writeUInt8(15, 8);
  assertProtocolCode(
    () => decodeJoinFrame(routeTooShort.subarray(0, 12 + 15 + CREDENTIAL.byteLength)),
    "route_id_length_invalid",
  );

  const credentialTooShort = Buffer.from(
    encodeJoinFrame("gateway", ROUTE, CREDENTIAL),
  );
  credentialTooShort.writeUInt16BE(15, 10);
  assertProtocolCode(
    () =>
      decodeJoinFrame(
        credentialTooShort.subarray(0, 12 + ROUTE.length + 15),
      ),
    "credential_length_invalid",
  );
});

test("encoders never emit malformed frames", () => {
  assertProtocolCode(
    () => encodeJoinFrame("gateway", "short", CREDENTIAL),
    "route_id_invalid",
  );
  assertProtocolCode(
    () => encodeJoinFrame("gateway", ROUTE, Buffer.alloc(15)),
    "credential_length_invalid",
  );
  assert.throws(
    () =>
      encodeAcceptedFrame({
        role: "gateway",
        connectionId: "not-a-uuid",
        maxFrameBytes: 1,
        maxQueuedBytes: 1,
      }),
    TypeError,
  );
});
