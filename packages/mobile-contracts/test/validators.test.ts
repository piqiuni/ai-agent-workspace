import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROTOCOL_LIMITS,
  findSupportedMethod,
  isContiguousStreamCursor,
  isOperationTerminal,
  isProtocolMessage,
  mayResendSameOperation,
  parseHello,
  parseProtocolMessage,
  selectProtocolVersion,
  validateCapabilityListPage,
  validateHello,
  validateOperationLookup,
  validateProtocolError,
  validateProtocolMessage,
  validateRequest,
  validateRequestForCapability,
  validateResponse,
  validateStreamAck,
  validateStreamEvent,
  validateSubscribeParams,
  validateSubscribeResult,
  validateWelcome,
  type CapabilityDescriptor,
} from "../src/index.js";

const ID_1 = "00000000-0000-4000-8000-000000000001";
const ID_2 = "00000000-0000-4000-8000-000000000002";
const ID_3 = "00000000-0000-4000-8000-000000000003";

const capabilities: CapabilityDescriptor[] = [
  {
    id: "core.sessions",
    revision: 1,
    support: "supported",
    methods: [
      { name: "sessions.list", revision: 1, safety: "read" },
      { name: "sessions.send", revision: 1, safety: "operation" },
    ],
  },
  {
    id: "core.models",
    revision: 1,
    support: "unknown",
    methods: [{ name: "models.chat.start", revision: 1, safety: "operation" }],
  },
];

test("hello/welcome handshake shapes and protocol version selection", () => {
  const hello = {
    v: 1,
    type: "hello",
    clientRequestId: ID_1,
    protocolVersions: [1],
    client: { platform: "ios", appVersion: "1.2.3", locale: "zh-CN" },
    extensions: { "com.example.trace": { sampled: true } },
  };
  assert.equal(validateHello(hello).ok, true);
  assert.equal(parseHello(hello).client.platform, "ios");

  const welcome = {
    v: 1,
    type: "welcome",
    replyTo: ID_1,
    protocolVersion: 1,
    connectionId: ID_2,
    connectionEpoch: "epoch-1",
    gatewayVersion: "0.1.73",
    protocolFeatures: ["core.events"],
    capabilitySetDigest: "sha256:abc",
    limits: DEFAULT_PROTOCOL_LIMITS,
  };
  assert.equal(validateWelcome(welcome).ok, true);
  assert.equal(selectProtocolVersion([2, 1, 9], [1]), 1);
  assert.equal(selectProtocolVersion([2], [1]), null);
  assert.equal(selectProtocolVersion([1, 2], [1, 2]), 2);
});

test("unknown fields, bad extensions, unsupported versions and unknown types fail closed", () => {
  const hello = {
    v: 1,
    type: "hello",
    clientRequestId: ID_1,
    protocolVersions: [1],
    client: { platform: "android", appVersion: "1" },
  };
  const unknownField = validateHello({ ...hello, userId: "forged" });
  assert.equal(unknownField.ok, false);
  assert.ok(!unknownField.ok && unknownField.issues.some((i) => i.code === "unknown_field"));

  const badExtension = validateHello({ ...hello, extensions: { trace: true } });
  assert.equal(badExtension.ok, false);

  const unsupported = validateProtocolMessage({ ...hello, v: 2 });
  assert.equal(unsupported.ok, false);
  assert.ok(!unsupported.ok && unsupported.issues.some((i) => i.code === "unsupported_protocol_version"));

  const unknown = validateProtocolMessage({ v: 1, type: "http.request" });
  assert.equal(unknown.ok, false);
  assert.ok(!unknown.ok && unknown.issues.some((i) => i.code === "unknown_message_type"));
  assert.equal(isProtocolMessage({ v: 1, type: "http.request" }), false);
});

test("capability list and write-safety classification", () => {
  const page = {
    capabilities,
    capabilitySetDigest: "digest",
    nextPageToken: "opaque",
  };
  assert.equal(validateCapabilityListPage(page).ok, true);
  const duplicate = validateCapabilityListPage({
    capabilities: [capabilities[0], capabilities[0]],
    capabilitySetDigest: "digest",
  });
  assert.equal(duplicate.ok, false);
  assert.ok(!duplicate.ok && duplicate.issues.some((i) => i.code === "protocol_invariant"));
  assert.equal(findSupportedMethod(capabilities, "models.chat.start"), undefined);

  const readRequest = {
    v: 1 as const,
    type: "request" as const,
    requestId: ID_1,
    method: "sessions.list",
    params: {},
  };
  assert.equal(validateRequest(readRequest).ok, true);
  assert.equal(validateRequestForCapability(readRequest, capabilities).ok, true);

  const missingOperation = {
    ...readRequest,
    requestId: ID_2,
    method: "sessions.send",
    params: { text: "hello" },
  };
  const missingResult = validateRequestForCapability(missingOperation, capabilities);
  assert.equal(missingResult.ok, false);
  assert.ok(!missingResult.ok && missingResult.issues.some((i) => i.path === "$.operationId"));

  const operation = validateRequestForCapability(
    { ...missingOperation, operationId: ID_3 },
    capabilities,
  );
  assert.equal(operation.ok, true);

  const readWithOperation = validateRequestForCapability(
    { ...readRequest, operationId: ID_3 },
    capabilities,
  );
  assert.equal(readWithOperation.ok, false);

  const unsupported = validateRequestForCapability(
    { ...readRequest, method: "models.chat.start", operationId: ID_3 },
    capabilities,
  );
  assert.equal(unsupported.ok, false);
});

test("responses and protocol errors enforce their discriminated shape", () => {
  assert.equal(
    validateResponse({
      v: 1,
      type: "response",
      replyTo: ID_1,
      ok: true,
      result: { items: [] },
    }).ok,
    true,
  );
  assert.equal(
    validateResponse({
      v: 1,
      type: "response",
      replyTo: ID_1,
      ok: true,
      result: null,
      error: { code: "internal_error", messageKey: "x", safeToRetrySameOperation: false },
    }).ok,
    false,
  );
  assert.equal(
    validateResponse({ v: 1, type: "response", replyTo: ID_1, ok: false }).ok,
    false,
  );

  const error = validateProtocolError({
    code: "operation_outcome_unknown",
    messageKey: "mobile.error.unknown",
    detail: "bounded diagnostic",
    operationId: ID_1,
    resource: { kind: "session", id: "native-1" },
    safeToRetrySameOperation: false,
    retryAfterMs: 1000,
  });
  assert.equal(error.ok, true);
  assert.equal(
    validateProtocolError({
      code: "made_up",
      messageKey: "mobile.error",
      safeToRetrySameOperation: false,
    }).ok,
    false,
  );
});

test("operation lookup enforces not_seen and receipt invariants", () => {
  const notSeen = validateOperationLookup({
    operationId: ID_1,
    state: "not_seen",
    safeToResendSameOperationId: true,
  });
  assert.equal(notSeen.ok, true);
  if (notSeen.ok) assert.equal(mayResendSameOperation(notSeen.value), true);

  const receipt = validateOperationLookup({
    operationId: ID_1,
    method: "sessions.send",
    state: "accepted",
    fingerprintMatched: true,
    safeToResendSameOperationId: false,
    resultRef: { kind: "session", id: "s" },
  });
  assert.equal(receipt.ok, true);
  if (receipt.ok) {
    assert.equal(mayResendSameOperation(receipt.value), false);
    assert.equal(isOperationTerminal(receipt.value.state), true);
  }

  assert.equal(
    validateOperationLookup({
      operationId: ID_1,
      method: "sessions.send",
      state: "in_progress",
      fingerprintMatched: true,
      safeToResendSameOperationId: true,
    }).ok,
    false,
  );
  assert.equal(
    validateOperationLookup({
      operationId: ID_1,
      method: "sessions.send",
      state: "rejected",
      fingerprintMatched: true,
      safeToResendSameOperationId: false,
    }).ok,
    false,
  );
  assert.equal(isOperationTerminal("in_progress"), false);
  assert.equal(isOperationTerminal("outcome_unknown"), true);
});

test("stream cursors, events, ack and resync invariants", () => {
  const cursor = { streamId: "session.transcript", epoch: "e1", seq: 1 };
  const next = { ...cursor, seq: 2 };
  assert.equal(isContiguousStreamCursor(cursor, next), true);
  assert.equal(isContiguousStreamCursor(cursor, { ...next, epoch: "e2" }), false);
  assert.equal(isContiguousStreamCursor(cursor, { ...next, seq: 3 }), false);

  const snapshot = {
    v: 1,
    type: "stream",
    subscriptionId: ID_1,
    topic: "session.transcript",
    event: { kind: "snapshot", page: { items: [] }, final: false, cursor },
    ackRequired: true,
  };
  assert.equal(validateStreamEvent(snapshot).ok, true);
  assert.ok(validateStreamEvent({ ...snapshot, ackRequired: false }).ok === false);
  assert.ok(
    validateStreamEvent({
      ...snapshot,
      event: { kind: "delta", delta: { index: 1 }, cursor: next },
      ackRequired: false,
    }).ok === false,
  );
  assert.ok(
    validateStreamEvent({
      ...snapshot,
      event: {
        kind: "resync_required",
        reason: "cursor_expired",
        nextCursor: next,
      },
      ackRequired: false,
    }).ok === true,
  );
  assert.ok(
    validateStreamEvent({
      ...snapshot,
      event: { kind: "closed", reason: "server drained" },
      ackRequired: false,
    }).ok === true,
  );
  assert.equal(
    validateStreamEvent({
      ...snapshot,
      event: { kind: "resync_required", reason: "not_a_reason" },
      ackRequired: false,
    }).ok,
    false,
  );
  assert.equal(
    validateStreamEvent({ ...snapshot, event: { kind: "delta", delta: null, cursor: { ...cursor, seq: 0 } } }).ok,
    false,
  );
  assert.equal(
    validateStreamAck({ v: 1, type: "stream.ack", subscriptionId: ID_1, cursor: next }).ok,
    true,
  );
});

test("subscribe params/result validation", () => {
  assert.equal(
    validateSubscribeParams({
      topic: "session.transcript",
      target: { kind: "session", id: "abc" },
      fromCursor: { streamId: "session.transcript", epoch: "e", seq: 1 },
      pageLimit: 50,
    }).ok,
    true,
  );
  assert.equal(validateSubscribeParams({ topic: "bad", pageLimit: 500 }).ok, false);
  assert.equal(
    validateSubscribeResult({
      subscriptionId: ID_1,
      topic: "session.transcript",
      mode: "snapshot_first",
      cursor: { streamId: "session.transcript", epoch: "e", seq: 1 },
    }).ok,
    true,
  );
  assert.equal(
    validateSubscribeResult({ subscriptionId: ID_1, topic: "session.transcript", mode: "wild" }).ok,
    false,
  );
});

test("JSON payloads enforce finite JSON values and depth bounds", () => {
  let nested: unknown = "end";
  for (let index = 0; index < 40; index += 1) nested = { next: nested };
  const request = {
    v: 1,
    type: "request",
    requestId: ID_1,
    method: "sessions.list",
    params: { nested },
  };
  assert.equal(validateRequest(request).ok, false);
  assert.equal(
    validateRequest({
      ...request,
      params: { value: Number.POSITIVE_INFINITY, fn: () => undefined },
    }).ok,
    false,
  );
  const parsed = parseProtocolMessage({
    v: 1,
    type: "response",
    replyTo: ID_1,
    ok: true,
    result: null,
  });
  assert.equal(parsed.type === "response" && parsed.ok ? parsed.result : "not-a-success", null);
});
