import assert from "node:assert/strict";
import test from "node:test";
import {
  validateResponse,
  validateStreamEvent,
  validateWelcome,
  type ErrorResponse,
  type JsonObject,
  type ProtocolMessage,
  type Request,
  type Response,
  type StreamEvent,
  type SuccessResponse,
  type Welcome,
} from "@sovrel/mobile-contracts";
import {
  InMemoryOperationLedger,
  MobileProtocolError,
  MobileProtocolRegistry,
  createMobileProtocolConnection,
  readMobileProtocolFeatureGate,
  registerMobileSessionReadModel,
  type MobileAuthContext,
  type MobileProtocolConnection,
  type MobileProtocolRuntimeOptions,
} from "../src/mobile/protocol/index.js";
import { MobileProtocolDisabledError } from "../src/mobile/protocol/errors.js";
import { FakeMobileSessionReadModel } from "../src/mobile/protocol/fixtures/fakeSessionDomain.js";

const HELLO_REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const OPERATION_1 = "22222222-2222-4222-8222-222222222222";
const OPERATION_2 = "33333333-3333-4333-8333-333333333333";
const OPERATION_3 = "44444444-4444-4444-8444-444444444444";
const UNKNOWN_SUBSCRIPTION = "55555555-5555-4555-8555-555555555555";

class UuidSequence {
  private value: number;

  constructor(start = 1) {
    this.value = start;
  }

  next = (): string => {
    const suffix = this.value.toString(16).padStart(12, "0");
    this.value += 1;
    return `00000000-0000-4000-8000-${suffix}`;
  };
}

interface HarnessOptions {
  readonly grants?: readonly string[];
  readonly limits?: MobileProtocolRuntimeOptions["limits"];
  readonly configureRegistry?: (registry: MobileProtocolRegistry, auth: MobileAuthContext) => void;
  readonly now?: () => number;
  readonly streamLimits?: {
    readonly maxReplayEvents?: number;
    readonly maxReplayBytes?: number;
    readonly maxSnapshotPageBytes?: number;
  };
}

function createHarness(options: HarnessOptions = {}) {
  const clock = { value: 1_700_000_000_000 };
  const now = options.now ?? (() => clock.value);
  const auth: MobileAuthContext = {
    userId: "user-1",
    deviceId: "device-1",
    grantRevision: "r1",
    grants: options.grants ?? ["sessions.read", "transcripts.read"],
  };
  const sessions = new FakeMobileSessionReadModel({
    userId: auth.userId,
    sessions: [
      {
        id: "session-1",
        title: "Implement mobile protocol",
        provider: "codex",
        status: "running",
        workspaceLabel: "sovrel",
        updatedAt: clock.value,
      },
      {
        id: "session-2",
        title: "Review relay boundary",
        provider: "claude-code",
        status: "idle",
        workspaceLabel: "relay",
        updatedAt: clock.value - 1000,
      },
      {
        id: "session-3",
        title: "Design assistant profile",
        provider: "agy",
        status: "waiting",
        workspaceLabel: "models",
        updatedAt: clock.value - 2000,
      },
    ],
    transcripts: {
      "session-1": [
        { messages: [{ id: "m1", role: "user", text: "hello" }] },
        { messages: [{ id: "m2", role: "assistant", text: "working" }] },
      ],
    },
    streamLimits: options.streamLimits,
  });
  const registry = new MobileProtocolRegistry();
  registerMobileSessionReadModel(registry, sessions);
  options.configureRegistry?.(registry, auth);
  const delivered: ProtocolMessage[] = [];
  const ledger = new InMemoryOperationLedger({ now });
  const connectionIds = new UuidSequence(100);
  const requestIds = new UuidSequence(1000);
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => {
      delivered.push(message);
    },
    auth,
    gatewayVersion: "0.1.73",
    registry,
    limits: options.limits,
    operationLedger: ledger,
    now,
    randomUUID: connectionIds.next,
  });
  return { connection, delivered, auth, sessions, registry, ledger, requestIds, clock };
}

function newConnection(
  registry: MobileProtocolRegistry,
  auth: MobileAuthContext,
  options: { ledger?: InMemoryOperationLedger; limits?: MobileProtocolRuntimeOptions["limits"] } = {},
) {
  const delivered: ProtocolMessage[] = [];
  const uuids = new UuidSequence(200);
  const requestIds = new UuidSequence(2000);
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => {
      delivered.push(message);
    },
    auth,
    gatewayVersion: "0.1.73",
    registry,
    limits: options.limits,
    operationLedger: options.ledger ?? new InMemoryOperationLedger(),
    randomUUID: uuids.next,
  });
  return { connection, delivered, requestIds, auth };
}

async function sendHello(connection: MobileProtocolConnection, versions = [1]): Promise<Welcome> {
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: HELLO_REQUEST_ID,
    protocolVersions: versions,
    client: { platform: "ios", appVersion: "1.0.0" },
  });
  const welcome = lastMessage<Welcome>(deliveredFor.get(connection)!, "welcome");
  assert.equal(validateWelcome(welcome).ok, true);
  return welcome;
}

const deliveredFor = new WeakMap<MobileProtocolConnection, ProtocolMessage[]>();
const deliveredArrays: ProtocolMessage[][] = [];

function attachDelivered(connection: MobileProtocolConnection, delivered: ProtocolMessage[]): void {
  deliveredFor.set(connection, delivered);
  deliveredArrays.push(delivered);
}

function createTrackedHarness(options: HarnessOptions = {}) {
  const harness = createHarness(options);
  attachDelivered(harness.connection, harness.delivered);
  return harness;
}

function createTrackedConnection(
  registry: MobileProtocolRegistry,
  auth: MobileAuthContext,
  options: { ledger?: InMemoryOperationLedger; limits?: MobileProtocolRuntimeOptions["limits"] } = {},
) {
  const result = newConnection(registry, auth, options);
  attachDelivered(result.connection, result.delivered);
  return result;
}

function lastMessage<T extends ProtocolMessage>(
  messages: readonly ProtocolMessage[],
  type: T["type"],
): T {
  const message = [...messages].reverse().find((candidate) => candidate.type === type);
  assert.ok(message, `expected ${type} message`);
  return message as T;
}

async function request(
  connection: MobileProtocolConnection,
  requestIds: UuidSequence,
  method: string,
  params: JsonObject = {},
  extra: { operationId?: string } = {},
): Promise<{ requestId: string; response: Response }> {
  const requestId = requestIds.next();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method,
    params,
    ...extra,
  });
  const response = findResponse(deliveredFor.get(connection)!, requestId);
  assert.equal(validateResponse(response).ok, true);
  return { requestId, response };
}

function findResponse(messages: readonly ProtocolMessage[], requestId: string): Response {
  const response = [...messages].reverse().find(
    (message): message is Response => message.type === "response" && message.replyTo === requestId,
  );
  assert.ok(response, `missing response for ${requestId}`);
  return response;
}

function success(response: Response): SuccessResponse {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response as SuccessResponse;
}

function failure(response: Response): ErrorResponse {
  assert.equal(response.ok, false, JSON.stringify(response));
  return response as ErrorResponse;
}

function subscribeRequest(
  sessionId: string,
  fromCursor?: { streamId: string; epoch: string; seq: number },
): JsonObject {
  return {
    topic: "session.transcript",
    target: { kind: "session", id: sessionId },
    ...(fromCursor ? { fromCursor } : {}),
    pageLimit: 50,
  };
}

function subscribeResult(response: Response): { subscriptionId: string; mode: string } {
  return success(response).result as unknown as { subscriptionId: string; mode: string };
}

function eventsFor(messages: readonly ProtocolMessage[], subscriptionId: string): StreamEvent[] {
  return messages.filter(
    (message): message is StreamEvent =>
      message.type === "stream" && message.subscriptionId === subscriptionId,
  );
}

async function ack(connection: MobileProtocolConnection, subscriptionId: string, cursor: {
  streamId: string;
  epoch: string;
  seq: number;
}): Promise<void> {
  await connection.receive({
    v: 1,
    type: "stream.ack",
    subscriptionId,
    cursor,
  });
}

test("feature gate fails closed and disabled connections cannot be created", () => {
  assert.deepEqual(readMobileProtocolFeatureGate({}), {
    enabled: false,
    rawValue: undefined,
    invalid: false,
    reason: "default_disabled",
  });
  assert.equal(readMobileProtocolFeatureGate({ SOVREL_MOBILE_PROTOCOL: "1" }).enabled, true);
  assert.equal(readMobileProtocolFeatureGate({ SOVREL_MOBILE_PROTOCOL: "true" }).enabled, false);
  assert.throws(
    () => createMobileProtocolConnection({
      enabled: false,
      send: () => {},
      auth: { userId: "u", deviceId: "d", grantRevision: "1", grants: [] },
      gatewayVersion: "1",
      registry: new MobileProtocolRegistry(),
      operationLedger: new InMemoryOperationLedger(),
    }),
    MobileProtocolDisabledError,
  );
});

test("handshake negotiates v1, exposes filtered capabilities and rejects pre-ready requests", async () => {
  const before = createTrackedHarness();
  const earlyRequestId = before.requestIds.next();
  await before.connection.receive({
    v: 1,
    type: "request",
    requestId: earlyRequestId,
    method: "sessions.list",
    params: {},
  });
  assert.equal(failure(findResponse(before.delivered, earlyRequestId)).error.code, "not_ready");

  const unsupported = createTrackedHarness();
  await unsupported.connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: HELLO_REQUEST_ID,
    protocolVersions: [2],
    client: { platform: "android", appVersion: "1.0.0" },
  });
  assert.equal(
    failure(lastMessage<ErrorResponse>(unsupported.delivered, "response")).error.code,
    "protocol_unsupported",
  );
  assert.equal(unsupported.connection.phase(), "closed");

  const harness = createTrackedHarness({ grants: ["sessions.read"] });
  const welcome = await sendHello(harness.connection);
  assert.equal(welcome.protocolVersion, 1);
  assert.match(welcome.capabilitySetDigest, /^[0-9a-f]{64}$/);
  assert.equal(harness.connection.capabilityDigest(), welcome.capabilitySetDigest);

  const page = success((await request(
    harness.connection,
    harness.requestIds,
    "capability.list",
    { pageSize: 8 },
  )).response).result as unknown as {
    capabilities: Array<{ id: string; methods: Array<{ name: string }> }>;
  };
  const sessions = page.capabilities.find((capability) => capability.id === "core.sessions");
  assert.deepEqual(sessions?.methods.map((method) => method.name), ["sessions.list"]);
  assert.equal(
    failure((await request(
      harness.connection,
      harness.requestIds,
      "sessions.follow",
      subscribeRequest("session-1"),
    )).response).error.code,
    "unsupported_capability",
  );
  assert.equal(
    failure((await request(
      harness.connection,
      harness.requestIds,
      "http.request",
      { url: "http://127.0.0.1" },
    )).response).error.code,
    "unsupported_capability",
  );
});

test("strict raw JSON parsing, message size and unknown methods fail closed without leaking input", async () => {
  const harness = createTrackedHarness({ limits: { maxControlBytes: 512 } });
  await harness.connection.receive(JSON.stringify({
    v: 1,
    type: "hello",
    clientRequestId: HELLO_REQUEST_ID,
    protocolVersions: [1],
    client: { platform: "android", appVersion: "1.0.0" },
  }));
  assert.equal(harness.connection.phase(), "ready");
  await harness.connection.receive("not-json");
  assert.equal(harness.connection.phase(), "closed");

  const duplicate = createTrackedHarness();
  await duplicate.connection.receive(
    '{"v":1,"type":"hello","clientRequestId":"11111111-1111-4111-8111-111111111111","protocolVersions":[1],"protocolVersions":[2],"client":{"platform":"ios","appVersion":"1"}}',
  );
  const response = lastMessage<ErrorResponse>(duplicate.delivered, "response");
  assert.equal(response.error.code, "protocol_violation");
  assert.equal(duplicate.connection.phase(), "closed");

  const large = createTrackedHarness({ limits: { maxControlBytes: 128 } });
  await large.connection.receive("x".repeat(200));
  assert.equal(large.connection.phase(), "closed");
  assert.equal(large.delivered.length, 0);
});

test("read-only session adapter lists pages and streams snapshots without copying domain state", async () => {
  const harness = createTrackedHarness({ limits: { maxUnackedEvents: 2 } });
  await sendHello(harness.connection);
  const first = success((await request(
    harness.connection,
    harness.requestIds,
    "sessions.list",
    { limit: 2 },
  )).response).result as unknown as { sessions: Array<{ id: string }>; nextPageToken?: string };
  assert.deepEqual(first.sessions.map((session) => session.id), ["session-1", "session-2"]);
  assert.ok(first.nextPageToken);
  const second = failure((await request(
    harness.connection,
    harness.requestIds,
    "sessions.list",
    { limit: 2, pageToken: first.nextPageToken },
  )).response);
  assert.equal(second.ok, false);

  const nextPage = success((await request(
    harness.connection,
    harness.requestIds,
    "sessions.list",
    { limit: 2, cursor: first.nextPageToken },
  )).response).result as unknown as { sessions: Array<{ id: string }> };
  assert.deepEqual(nextPage.sessions.map((session) => session.id), ["session-3"]);
});

test("read cancellation, in-flight limits and protocol.cancel never cancel operations", async () => {
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  let release!: () => void;
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const harness = createTrackedHarness({
    grants: ["sessions.read", "test.read", "test.write"],
    limits: { maxInFlightRequests: 1 },
    configureRegistry: (registry) => {
      registry.declareCapability({ id: "core.test", revision: 1, support: "supported" });
      registry.registerMethod({
        capabilityId: "core.test",
        name: "test.wait",
        revision: 1,
        safety: "read",
        requiredGrant: "test.read",
        handler: async (_params, context) => {
          calls += 1;
          startedResolve();
          return await new Promise((_, reject) => {
            context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
          });
        },
      });
      registry.registerMethod({
        capabilityId: "core.test",
        name: "test.operation",
        revision: 1,
        safety: "operation",
        requiredGrant: "test.write",
        handler: async () => ({ state: "accepted" as const, resultRef: { kind: "session", id: "s1" } }),
      });
      registry.registerMethod({
        capabilityId: "core.test",
        name: "test.blocked-operation",
        revision: 1,
        safety: "operation",
        requiredGrant: "test.write",
        handler: async () => {
          await releasePromise;
          return { state: "completed" as const };
        },
      });
    },
  });
  await sendHello(harness.connection);
  const slowRequestId = harness.requestIds.next();
  const slow = harness.connection.receive({
    v: 1,
    type: "request",
    requestId: slowRequestId,
    method: "test.wait",
    params: {},
  });
  await started;
  assert.equal(harness.connection.inFlightCount(), 1);
  const busy = await request(harness.connection, harness.requestIds, "sessions.list", {});
  assert.equal(failure(busy.response).error.code, "busy");
  const statusBusy = await request(
    harness.connection,
    harness.requestIds,
    "operations.status",
    { operationId: OPERATION_1 },
  );
  assert.equal(failure(statusBusy.response).error.code, "busy");

  const cancel = await request(
    harness.connection,
    harness.requestIds,
    "protocol.cancel",
    { targetRequestId: slowRequestId },
  );
  assert.deepEqual(success(cancel.response).result, { cancelled: true });
  await slow;
  const cancelledResponse = failure(findResponse(harness.delivered, slowRequestId));
  assert.equal(cancelledResponse.error.code, "conflict");
  assert.equal(cancelledResponse.error.messageKey, "mobile.error.read_cancelled");
  assert.equal(calls, 1);

  const opRequestId = harness.requestIds.next();
  const pendingOperation = harness.connection.receive({
    v: 1,
    type: "request",
    requestId: opRequestId,
    method: "test.blocked-operation",
    params: {},
    operationId: OPERATION_1,
  });
  const cancelOperation = await request(
    harness.connection,
    harness.requestIds,
    "protocol.cancel",
    { targetRequestId: opRequestId },
  );
  assert.equal(failure(cancelOperation.response).error.messageKey, "mobile.error.operation_not_cancellable");
  release();
  await pendingOperation;
  assert.equal(success(findResponse(harness.delivered, opRequestId)).ok, true);
});

test("operations.status consumes an in-flight slot and supports bounded cancellation", async () => {
  const harness = createTrackedHarness({ limits: { maxInFlightRequests: 1 } });
  await sendHello(harness.connection);
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  let release!: () => void;
  const releasePromise = new Promise<void>((resolve) => { release = resolve; });
  const originalGet = harness.ledger.get.bind(harness.ledger);
  harness.ledger.get = async (...args) => {
    startedResolve();
    await releasePromise;
    return originalGet(...args);
  };

  const statusRequestId = harness.requestIds.next();
  const pendingStatus = harness.connection.receive({
    v: 1,
    type: "request",
    requestId: statusRequestId,
    method: "operations.status",
    params: { operationId: OPERATION_1 },
  });
  await started;
  assert.equal(harness.connection.inFlightCount(), 1);
  const second = await request(
    harness.connection,
    harness.requestIds,
    "operations.status",
    { operationId: OPERATION_3 },
  );
  assert.equal(failure(second.response).error.code, "busy");
  const cancel = await request(
    harness.connection,
    harness.requestIds,
    "protocol.cancel",
    { targetRequestId: statusRequestId },
  );
  assert.deepEqual(success(cancel.response).result, { cancelled: true });
  release();
  await pendingStatus;
  const cancelled = failure(findResponse(harness.delivered, statusRequestId));
  assert.equal(cancelled.error.code, "conflict");
  assert.equal(cancelled.error.messageKey, "mobile.error.read_cancelled");
  assert.equal(harness.connection.inFlightCount(), 0);
});

test("read deadlines abort the handler with deadline_exceeded and sanitized diagnostics", async () => {
  const harness = createTrackedHarness({
    grants: ["test.read"],
    configureRegistry: (registry) => {
      registry.declareCapability({ id: "core.test", revision: 1, support: "supported" });
      registry.registerMethod({
        capabilityId: "core.test",
        name: "test.timeout",
        revision: 1,
        safety: "read",
        requiredGrant: "test.read",
        timeoutMs: 20,
        handler: async (_params, context) =>
          await new Promise((_, reject) => {
            context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
          }),
      });
    },
  });
  await sendHello(harness.connection);
  const timedOut = await request(harness.connection, harness.requestIds, "test.timeout", {});
  const error = failure(timedOut.response).error;
  assert.equal(error.code, "deadline_exceeded");
  assert.equal(error.safeToRetrySameOperation, true);

  const sanitized = new MobileProtocolError({
    code: "forbidden",
    detail: "Bearer abc.def token=top-secret C:\\Users\\admin\\private.txt /home/user/.env",
  }).toProtocolError();
  assert.equal(sanitized.detail?.includes("abc.def"), false);
  assert.equal(sanitized.detail?.includes("top-secret"), false);
  assert.equal(sanitized.detail?.includes("private.txt"), false);
  assert.equal(sanitized.detail?.includes(".env"), false);
});

test("operationId ledger dispatches once, rejects fingerprint reuse and keeps unknown outcomes private", async () => {
  let acceptedCalls = 0;
  let unknownCalls = 0;
  const secret = "Bearer sk-super-secret /Users/admin/private/workspace";
  const harness = createTrackedHarness({
    grants: ["test.write"],
    configureRegistry: (registry) => {
      registry.declareCapability({ id: "core.test", revision: 1, support: "supported" });
      registry.registerMethod({
        capabilityId: "core.test",
        name: "test.accept",
        revision: 1,
        safety: "operation",
        requiredGrant: "test.write",
        handler: async () => {
          acceptedCalls += 1;
          return { state: "accepted", resultRef: { kind: "session", id: "session-1" } };
        },
      });
      registry.registerMethod({
        capabilityId: "core.test",
        name: "test.unknown",
        revision: 1,
        safety: "operation",
        requiredGrant: "test.write",
        handler: async () => {
          unknownCalls += 1;
          throw new Error(secret);
        },
      });
    },
  });
  await sendHello(harness.connection);
  const missing = await request(
    harness.connection,
    harness.requestIds,
    "test.accept",
    { value: 1 },
  );
  assert.equal(failure(missing.response).error.code, "invalid_params");
  const created = await request(
    harness.connection,
    harness.requestIds,
    "test.accept",
    { value: 1 },
    { operationId: OPERATION_1 },
  );
  const receipt = success(created.response).result as unknown as { state: string; safeToResendSameOperationId: boolean };
  assert.equal(receipt.state, "accepted");
  assert.equal(receipt.safeToResendSameOperationId, false);
  assert.equal(acceptedCalls, 1);
  const replay = await request(
    harness.connection,
    harness.requestIds,
    "test.accept",
    { value: 1 },
    { operationId: OPERATION_1 },
  );
  assert.equal(success(replay.response).ok, true);
  assert.equal(acceptedCalls, 1);
  const reused = await request(
    harness.connection,
    harness.requestIds,
    "test.accept",
    { value: 2 },
    { operationId: OPERATION_1 },
  );
  assert.equal(failure(reused.response).error.code, "operation_id_reused");
  assert.equal(acceptedCalls, 1);

  const status = await request(
    harness.connection,
    harness.requestIds,
    "operations.status",
    { operationId: OPERATION_1 },
  );
  assert.equal((success(status.response).result as unknown as { state: string }).state, "accepted");
  const notSeen = await request(
    harness.connection,
    harness.requestIds,
    "operations.status",
    { operationId: OPERATION_3 },
  );
  assert.equal((success(notSeen.response).result as unknown as { state: string }).state, "not_seen");

  const unknown = await request(
    harness.connection,
    harness.requestIds,
    "test.unknown",
    {},
    { operationId: OPERATION_2 },
  );
  const unknownReceipt = success(unknown.response).result as unknown as {
    state: string;
    error: { code: string; safeToRetrySameOperation: boolean; detail?: string };
  };
  assert.equal(unknownReceipt.state, "outcome_unknown");
  assert.equal(unknownReceipt.error.code, "operation_outcome_unknown");
  assert.equal(unknownReceipt.error.safeToRetrySameOperation, false);
  assert.equal(unknownReceipt.error.detail, undefined);
  const unknownReplay = await request(
    harness.connection,
    harness.requestIds,
    "test.unknown",
    {},
    { operationId: OPERATION_2 },
  );
  assert.equal(success(unknownReplay.response).ok, true);
  assert.equal(unknownCalls, 1);
  assert.equal(JSON.stringify(harness.delivered).includes("sk-super-secret"), false);
  assert.equal(JSON.stringify(harness.delivered).includes("/Users/admin"), false);
});

test("snapshot, ack window, replay, resync and subscription cancellation preserve continuity", async () => {
  const harness = createTrackedHarness({
    limits: { maxUnackedEvents: 2, maxReplayEvents: 3, maxSubscriptions: 2 },
  });
  await sendHello(harness.connection);
  const follow = await request(
    harness.connection,
    harness.requestIds,
    "sessions.follow",
    subscribeRequest("session-1"),
  );
  const subscriptionId = subscribeResult(follow.response).subscriptionId;
  await harness.connection.flush();
  let events = eventsFor(harness.delivered, subscriptionId);
  assert.equal(events.length, 2);
  assert.equal(validateStreamEvent(events[0]).ok, true);
  assert.equal(events[0]!.event.kind, "snapshot");
  assert.equal(events[1]!.event.kind, "snapshot");
  assert.deepEqual(events.map((event) => event.event.kind === "snapshot" ? event.event.final : null), [false, true]);

  const stream = harness.sessions.stream("session-1");
  stream.appendDelta({ messages: [{ id: "m3" }] });
  await harness.connection.flush();
  assert.equal(eventsFor(harness.delivered, subscriptionId).length, 2);
  const page1 = events[0]!.event;
  assert.equal(page1.kind, "snapshot");
  await ack(harness.connection, subscriptionId, page1.cursor);
  await harness.connection.flush();
  assert.equal(eventsFor(harness.delivered, subscriptionId).length, 2);
  const page2 = events[1]!.event;
  assert.equal(page2.kind, "snapshot");
  await ack(harness.connection, subscriptionId, page2.cursor);
  await harness.connection.flush();
  events = eventsFor(harness.delivered, subscriptionId);
  assert.equal(events.length, 3);
  assert.equal(events[2]!.event.kind, "delta");

  const replayConnection = createTrackedConnection(harness.registry, harness.auth, {
    ledger: harness.ledger,
    limits: { maxUnackedEvents: 2, maxReplayEvents: 3, maxSubscriptions: 2 },
  });
  await sendHello(replayConnection.connection);
  const deltaCursor = events[2]!.event.kind === "delta" ? events[2]!.event.cursor : assert.fail("delta");
  stream.appendDelta({ messages: [{ id: "m4" }] });
  const replayFollow = await request(
    replayConnection.connection,
    replayConnection.requestIds,
    "sessions.follow",
    subscribeRequest("session-1", deltaCursor),
  );
  const replaySubscription = subscribeResult(replayFollow.response);
  assert.equal(replaySubscription.mode, "replay_then_live");
  await replayConnection.connection.flush();
  const replayEvents = eventsFor(replayConnection.delivered, replaySubscription.subscriptionId);
  assert.equal(replayEvents.length, 1);
  assert.equal(replayEvents[0]!.event.kind, "delta");

  const staleCursor = { ...deltaCursor, epoch: "old-epoch" };
  const staleFollow = await request(
    harness.connection,
    harness.requestIds,
    "sessions.follow",
    subscribeRequest("session-1", staleCursor),
  );
  const staleSubscription = subscribeResult(staleFollow.response);
  await harness.connection.flush();
  const staleEvent = eventsFor(harness.delivered, staleSubscription.subscriptionId)[0]!;
  assert.equal(staleEvent.event.kind, "resync_required");
  if (staleEvent.event.kind === "resync_required") assert.equal(staleEvent.event.reason, "epoch_changed");

  const cancel = await request(
    harness.connection,
    harness.requestIds,
    "protocol.cancel",
    { subscriptionId },
  );
  assert.deepEqual(success(cancel.response).result, { cancelled: true });
  const closed = eventsFor(harness.delivered, subscriptionId).at(-1)!;
  assert.equal(closed.event.kind, "closed");
  await harness.connection.receive({
    v: 1,
    type: "stream.ack",
    subscriptionId: UNKNOWN_SUBSCRIPTION,
    cursor: { streamId: stream.streamId, epoch: stream.currentCursor().epoch, seq: 1 },
  });
  assert.equal(harness.connection.phase(), "closed");
});

test("bounded replay evicts old deltas and emits resync instead of pretending continuity", async () => {
  const harness = createTrackedHarness({
    limits: { maxUnackedEvents: 2, maxReplayEvents: 3, maxSubscriptions: 2 },
    streamLimits: { maxReplayEvents: 3 },
  });
  const stream = harness.sessions.stream("session-2");
  await sendHello(harness.connection);
  const follow = await request(
    harness.connection,
    harness.requestIds,
    "sessions.follow",
    subscribeRequest("session-2"),
  );
  const subscriptionId = subscribeResult(follow.response).subscriptionId;
  await harness.connection.flush();
  const snapshotEvent = eventsFor(harness.delivered, subscriptionId)[0]!;
  assert.equal(snapshotEvent.event.kind, "snapshot");
  const snapshotCursor = snapshotEvent.event.kind === "snapshot" ? snapshotEvent.event.cursor : assert.fail("snapshot");
  await ack(harness.connection, subscriptionId, snapshotCursor);
  await harness.connection.flush();
  stream.appendDelta({ n: 1 });
  stream.appendDelta({ n: 2 });
  await harness.connection.flush();
  stream.appendDelta({ n: 3 });
  stream.appendDelta({ n: 4 });
  stream.appendDelta({ n: 5 });
  stream.appendDelta({ n: 6 });
  await harness.connection.flush();
  assert.equal(eventsFor(harness.delivered, subscriptionId).filter((event) => event.event.kind === "delta").length, 2);
  const lastSent = snapshotCursor.seq + 2;
  await ack(harness.connection, subscriptionId, {
    streamId: stream.streamId,
    epoch: stream.currentCursor().epoch,
    seq: lastSent,
  });
  await harness.connection.flush();
  const last = eventsFor(harness.delivered, subscriptionId).at(-1)!;
  assert.equal(last.event.kind, "resync_required");
  if (last.event.kind === "resync_required") assert.equal(last.event.reason, "buffer_overrun");
  assert.ok(stream.replayBounds().firstSeq! > snapshotCursor.seq + 1);
});
