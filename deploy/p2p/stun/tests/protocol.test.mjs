import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

import {
  classifyStunDatagram,
  encodeBindingResponse,
  sourceIdentity,
  STUN_MAX_FIXED_RESPONSE_BYTES,
} from "../protocol.mjs";
import {
  buildAttribute,
  buildBindingRequest,
  buildMessage,
  decodeBindingResponse,
  readConfigExample,
} from "./helpers.mjs";

const amplification = readConfigExample().amplification;

test("Binding request accepts empty and comprehension-optional attributes", () => {
  const transactionId = randomBytes(12);
  const empty = classifyStunDatagram(buildBindingRequest(transactionId), amplification);
  assert.equal(empty.kind, "binding");
  assert.deepEqual(empty.transactionId, transactionId);
  assert.equal(empty.requestBytes, 20);

  const withOptional = buildBindingRequest(transactionId, [
    buildAttribute(0x8022, Buffer.from("sovrel-test")),
    buildAttribute(0x8028, Buffer.alloc(4, 7)),
  ]);
  const classified = classifyStunDatagram(withOptional, amplification);
  assert.equal(classified.kind, "binding");
  assert.deepEqual(classified.transactionId, transactionId);
});

test("TURN and non-Binding messages are classified as unsupported", () => {
  for (const messageType of [0x0003, 0x0004, 0x0008, 0x0009, 0x0016, 0x0103]) {
    const { message } = buildMessage(messageType, randomBytes(12));
    const classified = classifyStunDatagram(message, amplification);
    assert.equal(classified.kind, "drop");
    assert.equal(classified.reason, "unsupported");
    assert.equal(classified.code, "unsupported_message_type");
  }

  const required = buildMessage(0x0001, randomBytes(12), [
    buildAttribute(0x0024, Buffer.alloc(4)),
  ]).message;
  const classified = classifyStunDatagram(required, amplification);
  assert.equal(classified.kind, "drop");
  assert.equal(classified.reason, "unsupported");
  assert.equal(classified.code, "comprehension_required_attribute");
});

test("malformed framing and attribute lengths fail closed", () => {
  const wrongCookie = buildBindingRequest(randomBytes(12));
  wrongCookie.writeUInt32BE(0x01020304, 4);
  assert.equal(classifyStunDatagram(wrongCookie, amplification).code, "invalid_magic_cookie");

  const short = Buffer.alloc(19);
  assert.equal(classifyStunDatagram(short, amplification).code, "truncated_header");

  const trailing = Buffer.concat([buildBindingRequest(randomBytes(12)), Buffer.from([0])]);
  assert.equal(classifyStunDatagram(trailing, amplification).code, "invalid_message_length");

  const badAttribute = Buffer.alloc(28);
  buildBindingRequest(randomBytes(12)).copy(badAttribute);
  badAttribute.writeUInt16BE(8, 2);
  badAttribute.writeUInt16BE(0x8022, 20);
  badAttribute.writeUInt16BE(16, 22);
  assert.equal(
    classifyStunDatagram(badAttribute, amplification).code,
    "invalid_attribute_length",
  );

  const tooMany = buildBindingRequest(
    randomBytes(12),
    Array.from({ length: 9 }, () => buildAttribute(0x8022, Buffer.from("x"))),
  );
  const tooManyResult = classifyStunDatagram(tooMany, amplification);
  assert.equal(tooManyResult.reason, "oversized");
  assert.equal(tooManyResult.code, "too_many_attributes");

  const oversized = Buffer.alloc(amplification.maxRequestBytes + 1);
  assert.equal(classifyStunDatagram(oversized, amplification).code, "request_too_large");
});

test("Binding responses encode XOR-MAPPED-ADDRESS for IPv4 and IPv6 only", () => {
  const transactionId = randomBytes(12);
  const ipv4Response = encodeBindingResponse(transactionId, "203.0.113.9", 54321);
  assert.equal(ipv4Response.length, 32);
  assert.ok(ipv4Response.length <= STUN_MAX_FIXED_RESPONSE_BYTES);
  const ipv4 = decodeBindingResponse(ipv4Response);
  assert.deepEqual(ipv4.transactionId, transactionId);
  assert.deepEqual(
    { family: ipv4.family, address: ipv4.address, port: ipv4.port },
    { family: "ipv4", address: "203.0.113.9", port: 54321 },
  );

  const ipv6Response = encodeBindingResponse(
    transactionId,
    "2001:db8:0:0:0:0:0:abcd",
    3478,
  );
  assert.equal(ipv6Response.length, 44);
  assert.ok(ipv6Response.length <= STUN_MAX_FIXED_RESPONSE_BYTES);
  const ipv6 = decodeBindingResponse(ipv6Response);
  assert.deepEqual(ipv6.transactionId, transactionId);
  assert.deepEqual(
    { family: ipv6.family, address: ipv6.address, port: ipv6.port },
    { family: "ipv6", address: "2001:db8::abcd", port: 3478 },
  );

  const mappedResponse = encodeBindingResponse(transactionId, "::ffff:198.51.100.7", 40000);
  assert.equal(mappedResponse.length, 32);
  assert.equal(decodeBindingResponse(mappedResponse).address, "198.51.100.7");
  assert.throws(() => encodeBindingResponse(transactionId, "localhost", 3478));
  assert.throws(() => encodeBindingResponse(transactionId, "127.0.0.1", 0));
});

test("source identity normalizes mapped addresses without retaining ports", () => {
  assert.equal(sourceIdentity("127.0.0.1"), sourceIdentity("::ffff:127.0.0.1"));
  assert.notEqual(sourceIdentity("127.0.0.1"), sourceIdentity("127.0.0.2"));
});
