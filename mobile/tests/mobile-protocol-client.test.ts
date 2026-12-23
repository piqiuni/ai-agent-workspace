import assert from 'node:assert/strict';
import test from 'node:test';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import { createMobileProtocolClientFactory } from '../src/transport/mobileProtocolClient';
import { encodeBinaryTransferFrame } from '@sovrel/mobile-contracts';

const DIGEST = 'a'.repeat(64);
const LIMITS = {
  maxControlBytes: 65_536,
  maxSnapshotPageBytes: 262_144,
  maxBinaryFrameBytes: 524_288,
  maxInFlightRequests: 32,
  maxSubscriptions: 16,
  maxUnackedEvents: 128,
  maxReplayEvents: 200,
  maxReplayBytes: 4_194_304,
};

function frame(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(
    typeof value === 'string' ? value : JSON.stringify(value),
  );
  const output = new Uint8Array(payload.length + 4);
  output[0] = (payload.length >>> 24) & 0xff;
  output[1] = (payload.length >>> 16) & 0xff;
  output[2] = (payload.length >>> 8) & 0xff;
  output[3] = payload.length & 0xff;
  output.set(payload, 4);
  return output;
}

function concatFrames(...values: unknown[]): Uint8Array {
  const parts = values.map((value) => (value instanceof Uint8Array ? value : frame(value)));
  const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

class ProtocolTestTransport {
  readonly sent: Record<string, unknown>[] = [];
  readonly binarySent: Uint8Array[] = [];
  readonly #frameListeners = new Set<(payload: Uint8Array) => void>();
  readonly #closeListeners = new Set<(event: { code: string }) => void>();
  responder: (message: Record<string, unknown>) => unknown = () => null;
  closed = false;

  async send(payload: Uint8Array): Promise<void> {
    if (
      payload.byteLength >= 64 &&
      payload[0] === 1 &&
      (payload[1] === 1 || payload[1] === 2)
    ) {
      this.binarySent.push(Uint8Array.from(payload));
      return;
    }
    const length =
      (payload[0]! * 0x1000000) +
      ((payload[1]! << 16) >>> 0) +
      (payload[2]! << 8) +
      payload[3]!;
    const message = JSON.parse(
      new TextDecoder().decode(payload.slice(4, 4 + length)),
    ) as Record<string, unknown>;
    this.sent.push(message);
    const response = this.responder(message);
    if (response !== null && response !== undefined) {
      const payload = response instanceof Uint8Array ? response : frame(response);
      queueMicrotask(() => {
        for (const listener of this.#frameListeners) listener(payload);
      });
    }
  }

  onFrame(listener: (payload: Uint8Array) => void): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
  }

  emit(value: unknown): void {
    const payload = frame(value);
    queueMicrotask(() => {
      for (const listener of this.#frameListeners) listener(payload);
    });
  }

  emitRaw(payload: Uint8Array): void {
    const copied = Uint8Array.from(payload);
    queueMicrotask(() => {
      for (const listener of this.#frameListeners) listener(copied);
    });
  }

  onClose(listener: (event: { code: string }) => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const listener of this.#closeListeners) listener({ code: 'closed' });
  }
}

test('protocol client performs strict hello, Welcome, and paginated capability negotiation', async () => {
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type === 'hello') {
      return {
        v: 1,
        type: 'welcome',
        replyTo: message.clientRequestId,
        protocolVersion: 1,
        connectionId: '11111111-1111-4111-8111-111111111111',
        connectionEpoch: 'epoch-1',
        gatewayVersion: '0.1.73',
        protocolFeatures: ['snapshot-first'],
        capabilitySetDigest: DIGEST,
        limits: LIMITS,
      };
    }
    if (message.type === 'request' && message.method === 'capability.list') {
      const params = message.params as { pageToken?: string };
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: params.pageToken === undefined
          ? {
            capabilities: [{
              id: 'core.sessions',
              revision: 1,
              support: 'supported',
              methods: [{ name: 'sessions.list', revision: 1, safety: 'read' }],
            }],
            capabilitySetDigest: DIGEST,
            nextPageToken: 'next-page',
          }
          : {
            capabilities: [{
              id: 'core.tasks',
              revision: 2,
              support: 'unknown',
              methods: [{ name: 'tasks.read', revision: 2, safety: 'read' }],
            }],
            capabilitySetDigest: DIGEST,
          },
      };
    }
    return null;
  };

  const client = createMobileProtocolClientFactory({ appVersion: '0.1.73' }).create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport,
    approvedGrants: ['sessions.read'],
    platform: 'ios',
    appVersion: '0.1.73',
  });
  const result = await client.handshake();
  assert.equal(result.protocolVersion, 1);
  assert.equal(result.connectionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(result.connectionEpoch, 'epoch-1');
  assert.equal(result.capabilitySetDigest, DIGEST);
  assert.equal(result.limits.maxControlBytes, 65_536);
  assert.equal(result.gatewayVersion, '0.1.73');
  assert.deepEqual(result.features, ['snapshot-first']);
  assert.deepEqual(result.capabilities, [
    {
      id: 'core.sessions',
      revision: 1,
      support: 'supported',
      methods: [{ name: 'sessions.list', revision: 1, safety: 'read' }],
    },
    {
      id: 'core.tasks',
      revision: 2,
      support: 'unknown',
      methods: [{ name: 'tasks.read', revision: 2, safety: 'read' }],
    },
  ]);
  assert.equal(transport.sent.length, 3);
  assert.deepEqual(transport.sent[0]?.client, { platform: 'ios', appVersion: '0.1.73' });
  assert.equal(transport.sent[1]?.method, 'capability.list');
  assert.deepEqual(transport.sent[1]?.params, { pageSize: 32 });
  assert.deepEqual(transport.sent[2]?.params, { pageSize: 32, pageToken: 'next-page' });
  await client.close('test_complete');
  assert.equal(transport.closed, true);
});

test('duplicate JSON keys in a Welcome are rejected before negotiation can continue', async () => {
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type !== 'hello') return null;
    return `{"v":1,"type":"welcome","replyTo":"${String(message.clientRequestId)}","protocolVersion":1,"protocolVersion":2}`;
  };
  const client = createMobileProtocolClientFactory().create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport,
    approvedGrants: [],
  });
  await assert.rejects(
    client.handshake(),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_incompatible',
  );
  assert.equal(transport.sent.length, 1);
});

test('protocol client request is ready-gated and preserves operation IDs', async () => {
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type === 'hello') {
      return {
        v: 1,
        type: 'welcome',
        replyTo: message.clientRequestId,
        protocolVersion: 1,
        connectionId: '11111111-1111-4111-8111-111111111111',
        connectionEpoch: 'epoch-1',
        gatewayVersion: '0.1.73',
        protocolFeatures: [],
        capabilitySetDigest: DIGEST,
        limits: LIMITS,
      };
    }
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [{
            id: 'mobile.pairing',
            revision: 1,
            support: 'supported',
            methods: [
              { name: 'pairing.enroll', revision: 1, safety: 'operation' },
              { name: 'pairing.status', revision: 1, safety: 'read' },
            ],
          }, {
            id: 'mobile.future',
            revision: 1,
            support: 'unknown',
            methods: [
              { name: 'future.refresh', revision: 1, safety: 'read' },
            ],
          }],
          capabilitySetDigest: DIGEST,
        },
      };
    }
    if (message.type === 'request' && message.method === 'pairing.enroll') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          state: 'accepted',
          resultRef: {
            kind: 'mobile-pairing-request',
            id: 'mpr:v1:33333333-3333-4333-8333-333333333333',
          },
        },
      };
    }
    return null;
  };
  const client = createMobileProtocolClientFactory().create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport,
    approvedGrants: [],
  });
  await assert.rejects(
    client.request('pairing.status', { requestId: 'x' }),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_incompatible',
  );
  await client.handshake();
  const operationId = '33333333-3333-4333-8333-333333333333';
  const result = await client.request(
    'pairing.enroll',
    { requestId: `mpr:v1:${operationId}` },
    { operationId },
  );
  assert.deepEqual(result, {
    state: 'accepted',
    resultRef: {
      kind: 'mobile-pairing-request',
      id: `mpr:v1:${operationId}`,
    },
  });
  assert.equal(transport.sent.at(-1)?.method, 'pairing.enroll');
  assert.equal(transport.sent.at(-1)?.operationId, operationId);
  const sentBeforeUnadvertised = transport.sent.length;
  await assert.rejects(
    client.request('future.refresh', {}),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_incompatible',
  );
  assert.equal(transport.sent.length, sentBeforeUnadvertised);
  await assert.rejects(
    client.request('pairing.status', { requestId: 'x' }, { operationId: 'bad' }),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_failed',
  );
  await client.close('test_complete');
});

test('capability digest drift fails closed and transport loss settles pending requests', async () => {
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type === 'hello') {
      return {
        v: 1,
        type: 'welcome',
        replyTo: message.clientRequestId,
        protocolVersion: 1,
        connectionId: '11111111-1111-4111-8111-111111111111',
        connectionEpoch: 'epoch-1',
        gatewayVersion: '0.1.73',
        protocolFeatures: [],
        capabilitySetDigest: DIGEST,
        limits: LIMITS,
      };
    }
    if (message.type === 'request') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [],
          capabilitySetDigest: 'b'.repeat(64),
        },
      };
    }
    return null;
  };
  const first = createMobileProtocolClientFactory().create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport,
    approvedGrants: [],
  });
  await assert.rejects(first.handshake(), ProtocolAdapterError);

  const secondTransport = new ProtocolTestTransport();
  const second = createMobileProtocolClientFactory().create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport: secondTransport,
    approvedGrants: [],
  });
  const pending = second.handshake();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await secondTransport.close();
  await assert.rejects(
    pending,
    (error: unknown) =>
      error instanceof ProtocolAdapterError &&
      error.code === 'protocol_connection_lost',
  );
});

test('protocol client streams snapshot/delta events, ACKs cursors, and surfaces resync closure', async () => {
  const transport = new ProtocolTestTransport();
  let subscriptionSequence = 0;
  transport.responder = (message) => {
    if (message.type === 'hello') {
      return {
        v: 1,
        type: 'welcome',
        replyTo: message.clientRequestId,
        protocolVersion: 1,
        connectionId: '11111111-1111-4111-8111-111111111111',
        connectionEpoch: 'epoch-1',
        gatewayVersion: '0.1.73',
        protocolFeatures: [],
        capabilitySetDigest: DIGEST,
        limits: LIMITS,
      };
    }
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [{
            id: 'core.sessions',
            revision: 1,
            support: 'supported',
            methods: [
              { name: 'sessions.list', revision: 1, safety: 'read' },
              { name: 'sessions.follow', revision: 1, safety: 'stream' },
            ],
          }],
          capabilitySetDigest: DIGEST,
        },
      };
    }
    if (message.type === 'request' && message.method === 'sessions.follow') {
      subscriptionSequence += 1;
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          subscriptionId:
            subscriptionSequence === 1
              ? '22222222-2222-4222-8222-222222222222'
              : '33333333-3333-4333-8333-333333333333',
          topic: 'session.transcript',
          mode: 'snapshot_first',
        },
      };
    }
    if (message.type === 'request' && message.method === 'protocol.cancel') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: { cancelled: true },
      };
    }
    return null;
  };
  const client = createMobileProtocolClientFactory().create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport,
    approvedGrants: ['sessions.read', 'transcripts.read'],
  });
  await client.handshake();
  const events: string[] = [];
  const invalidations: string[] = [];
  const subscription = await client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript', target: { kind: 'session', id: 's-1' } },
    onEvent: (event) => {
      events.push(event.kind);
    },
    onInvalidated: (error) => {
      invalidations.push(error.code);
    },
  });
  const cursor = { streamId: 'session.transcript:s-1', epoch: 'stream-epoch-1', seq: 1 };
  transport.emit({
    v: 1,
    type: 'stream',
    subscriptionId: subscription.subscriptionId,
    topic: 'session.transcript',
    ackRequired: true,
    event: {
      kind: 'snapshot',
      page: { messages: [] },
      final: true,
      cursor,
    },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await subscription.ack(cursor);
  assert.deepEqual(events, ['snapshot']);
  assert.equal(transport.sent.at(-1)?.type, 'stream.ack');
  assert.deepEqual(transport.sent.at(-1)?.cursor, cursor);
  const deltaCursor = { ...cursor, seq: 2 };
  transport.emit({
    v: 1,
    type: 'stream',
    subscriptionId: subscription.subscriptionId,
    topic: 'session.transcript',
    ackRequired: true,
    event: { kind: 'delta', delta: { type: 'message' }, cursor: deltaCursor },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await subscription.ack(deltaCursor);
  assert.deepEqual(events, ['snapshot', 'delta']);
  assert.deepEqual(transport.sent.at(-1)?.cursor, deltaCursor);

  transport.emit({
    v: 1,
    type: 'stream',
    subscriptionId: subscription.subscriptionId,
    topic: 'session.transcript',
    ackRequired: false,
    event: { kind: 'resync_required', reason: 'epoch_changed', nextCursor: cursor },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['snapshot', 'delta', 'resync-required']);
  assert.equal(subscription.closed, true);
  await assert.rejects(subscription.ack(cursor), ProtocolAdapterError);

  const second = await client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript', target: { kind: 'session', id: 's-2' } },
    onEvent: () => {},
    onInvalidated: (error) => {
      invalidations.push(error.code);
    },
  });
  assert.equal(second.closed, false);
  await transport.close();
  assert.deepEqual(invalidations, ['protocol_connection_lost']);
});

test('authorization_revoked response is preserved as a typed terminal protocol error', async () => {
  const transport = new ProtocolTestTransport();
  let subscriptionSequence = 0;
  transport.responder = (message) => {
    if (message.type === 'hello') {
      return {
        v: 1,
        type: 'welcome',
        replyTo: message.clientRequestId,
        protocolVersion: 1,
        connectionId: '11111111-1111-4111-8111-111111111111',
        connectionEpoch: 'epoch-1',
        gatewayVersion: '0.1.73',
        protocolFeatures: [],
        capabilitySetDigest: DIGEST,
        limits: LIMITS,
      };
    }
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [{
            id: 'core.sessions',
            revision: 1,
            support: 'supported',
            methods: [
              { name: 'sessions.list', revision: 1, safety: 'read' },
              { name: 'sessions.follow', revision: 1, safety: 'stream' },
            ],
          }],
          capabilitySetDigest: DIGEST,
        },
      };
    }
    if (message.type === 'request' && message.method === 'sessions.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: false,
        error: {
          code: 'authorization_revoked',
          messageKey: 'mobile.error.authorization_revoked',
          safeToRetrySameOperation: false,
        },
      };
    }
    if (message.type === 'request' && message.method === 'sessions.follow') {
      subscriptionSequence += 1;
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          subscriptionId: '44444444-4444-4444-8444-444444444444',
          topic: 'session.transcript',
          mode: 'snapshot_first',
        },
      };
    }
    return null;
  };
  const client = createMobileProtocolClientFactory().create({
    gatewayId: 'gw:v1:00000000-0000-4000-8000-000000000001',
    deviceId: 'dev:v1:00000000-0000-4000-8000-000000000002',
    transport,
    approvedGrants: ['sessions.read'],
  });
  await client.handshake();
  const invalidations: string[] = [];
  const stream = await client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript' },
    onEvent: () => {},
    onInvalidated: (error) => invalidations.push(error.code),
  });
  assert.equal(subscriptionSequence, 1);
  await assert.rejects(
    client.request('sessions.list', { limit: 10 }),
    (error: unknown) =>
      error instanceof ProtocolAdapterError &&
      error.code === 'authorization_revoked' &&
      error.protocolCode === 'authorization_revoked' &&
      error.safeToRetrySameOperation === false,
  );
  assert.deepEqual(invalidations, ['authorization_revoked']);
  assert.equal(stream.closed, true);
});

const TEST_GATEWAY = 'gw:v1:00000000-0000-4000-8000-000000000001';
const TEST_DEVICE = 'dev:v1:00000000-0000-4000-8000-000000000002';
const TEST_SUBSCRIPTION = '22222222-2222-4222-8222-222222222222';
const TEST_USER_SCOPE = `usr:v1:${'b'.repeat(64)}`;

function testClient(
  transport: ProtocolTestTransport,
  onFailure?: (error: ProtocolAdapterError) => void,
) {
  return createMobileProtocolClientFactory().create({
    gatewayId: TEST_GATEWAY,
    deviceId: TEST_DEVICE,
    transport,
    approvedGrants: ['sessions.read', 'transcripts.read', 'sessions.send'],
    ...(onFailure ? { onFailure } : {}),
  });
}

function welcome(
  message: Record<string, unknown>,
  extensions?: unknown,
): Record<string, unknown> {
  return {
    v: 1,
    type: 'welcome',
    replyTo: message.clientRequestId,
    protocolVersion: 1,
    connectionId: '11111111-1111-4111-8111-111111111111',
    connectionEpoch: 'epoch-1',
    gatewayVersion: '0.1.73',
    protocolFeatures: [],
    capabilitySetDigest: DIGEST,
    limits: LIMITS,
    ...(extensions === undefined ? {} : { extensions }),
  };
}

function streamFixture(
  onEvent?: (event: Record<string, unknown>) => void | Promise<void>,
  followResult?: (message: Record<string, unknown>, call: number) => unknown,
) {
  const transport = new ProtocolTestTransport();
  const failures: ProtocolAdapterError[] = [];
  const invalidations: ProtocolAdapterError[] = [];
  let followCalls = 0;
  transport.responder = (message) => {
    if (message.type === 'hello') return welcome(message);
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [{
            id: 'core.sessions',
            revision: 1,
            support: 'supported',
            methods: [{ name: 'sessions.follow', revision: 1, safety: 'stream' }],
          }],
          capabilitySetDigest: DIGEST,
        },
      };
    }
    if (message.type === 'request' && message.method === 'sessions.follow') {
      followCalls += 1;
      const custom = followResult?.(message, followCalls);
      if (custom !== undefined) return custom;
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          subscriptionId: TEST_SUBSCRIPTION,
          topic: 'session.transcript',
          mode: 'snapshot_first',
        },
      };
    }
    if (message.type === 'request' && message.method === 'protocol.cancel') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: { cancelled: true },
      };
    }
    return null;
  };
  const client = testClient(transport, (error) => failures.push(error));
  return { transport, client, failures, invalidations, onEvent };
}

function streamFrame(
  subscriptionId: string,
  event: Record<string, unknown>,
  topic = 'session.transcript',
): Record<string, unknown> {
  return {
    v: 1,
    type: 'stream',
    subscriptionId,
    topic,
    ackRequired: true,
    event,
  };
}

async function settleStream(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('authenticated terminal authorization_revoked is distinct from ordinary peer close', async () => {
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type === 'hello') return welcome(message);
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: { capabilities: [], capabilitySetDigest: DIGEST },
      };
    }
    return null;
  };
  const failures: ProtocolAdapterError[] = [];
  const client = testClient(transport, (error) => failures.push(error));
  await client.handshake();
  transport.emit({
    v: 1,
    type: 'terminal',
    reason: 'authorization_revoked',
    closeCode: 4012,
    messageKey: 'mobile.error.authorization_revoked',
    safeToRetrySameOperation: false,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.code, 'authorization_revoked');
  assert.equal(failures[0]?.protocolCode, 'authorization_revoked');
  await assert.rejects(client.request('sessions.list', {}), ProtocolAdapterError);

  const peerTransport = new ProtocolTestTransport();
  peerTransport.responder = transport.responder;
  const peerFailures: ProtocolAdapterError[] = [];
  const peerClient = testClient(peerTransport, (error) => peerFailures.push(error));
  await peerClient.handshake();
  await peerTransport.close();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(peerFailures[0]?.code, 'protocol_connection_lost');
  assert.notEqual(peerFailures[0]?.code, 'authorization_revoked');
});

test('Welcome cache userScope is strictly parsed and invalid extensions degrade to do-not-persist', async () => {
  for (const [extensions, expected] of [
    [{ 'sovrel.cache': { v: 1, userScope: TEST_USER_SCOPE } }, TEST_USER_SCOPE],
    [{ 'sovrel.cache': { v: 1, userScope: 'raw-user-id' } }, undefined],
    [{}, undefined],
    [undefined, undefined],
  ] as const) {
    const transport = new ProtocolTestTransport();
    transport.responder = (message) => {
      if (message.type === 'hello') return welcome(message, extensions);
      if (message.type === 'request' && message.method === 'capability.list') {
        return {
          v: 1,
          type: 'response',
          replyTo: message.requestId,
          ok: true,
          result: { capabilities: [], capabilitySetDigest: DIGEST },
        };
      }
      return null;
    };
    const client = testClient(transport);
    const result = await client.handshake();
    assert.equal(result.userScope, expected);
  }
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type === 'hello') return welcome(message, ['not-an-object']);
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: { capabilities: [], capabilitySetDigest: DIGEST },
      };
    }
    return null;
  };
  await assert.rejects(
    testClient(transport).handshake(),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_incompatible',
  );
});

test('operation methods require an operationId before any request is sent', async () => {
  const transport = new ProtocolTestTransport();
  transport.responder = (message) => {
    if (message.type === 'hello') return welcome(message);
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [{
            id: 'core.sessions',
            revision: 1,
            support: 'supported',
            methods: [{ name: 'sessions.send', revision: 1, safety: 'operation' }],
          }],
          capabilitySetDigest: DIGEST,
        },
      };
    }
    return null;
  };
  const client = testClient(transport);
  await client.handshake();
  const sent = transport.sent.length;
  await assert.rejects(
    client.request('sessions.send', { text: 'hi' }),
    (error: unknown) =>
      error instanceof ProtocolAdapterError &&
      error.protocolCode === 'invalid_params' &&
      error.safeToRetrySameOperation === true,
  );
  assert.equal(transport.sent.length, sent);
});

test('stream callbacks serialize, duplicate frames dedupe, and ACK requires the exact accepted cursor', async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const order: string[] = [];
  const fixture = streamFixture(async (event) => {
    const seq = (event.cursor as { seq: number }).seq;
    order.push(`start-${seq}`);
    if (seq === 1) await firstGate;
    order.push(`end-${seq}`);
  });
  await fixture.client.handshake();
  const subscription = await fixture.client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript' },
    onEvent: (event) => fixture.onEvent?.({ ...event }),
    onInvalidated: (error) => fixture.invalidations.push(error),
  });
  const c1 = { streamId: 'session.transcript:1', epoch: 'stream-1', seq: 1 };
  const c2 = { ...c1, seq: 2 };
  fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
    kind: 'snapshot', page: { messages: [] }, final: true, cursor: c1,
  }));
  fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
    kind: 'delta', delta: { text: 'a' }, cursor: c2,
  }));
  await settleStream();
  assert.deepEqual(order, ['start-1']);
  let queuedAckState = 'pending';
  const queuedAck = subscription.ack(c1).then(
    () => {
      queuedAckState = 'resolved';
    },
    () => {
      queuedAckState = 'rejected';
    },
  );
  assert.equal(queuedAckState, 'pending');
  releaseFirst();
  await settleStream();
  await queuedAck;
  assert.equal(queuedAckState, 'resolved');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  assert.deepEqual(
    fixture.transport.sent
      .filter((message) => message.type === 'stream.ack')
      .map((message) => (message.cursor as { seq: number }).seq),
    [1],
  );
  await assert.rejects(subscription.ack(c1), ProtocolAdapterError);
  await subscription.ack(c2);
  assert.deepEqual(fixture.transport.sent.at(-1)?.cursor, c2);
  fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
    kind: 'delta', delta: { text: 'duplicate' }, cursor: c2,
  }));
  await settleStream();
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);
  await subscription.ack(c2);
});

test('stream cursor mismatch, gaps, out-of-order, callback failure, and malformed frames fail closed', async () => {
  const cases: Array<{
    readonly label: string;
    readonly event: (seq: number) => Record<string, unknown>;
    readonly code: string;
  }> = [
    {
      label: 'cursor mismatch',
      event: (seq) => ({
        kind: 'delta',
        delta: {},
        cursor: {
          streamId: seq === 1 ? 'session.transcript:1' : 'session.transcript:other',
          epoch: 'stream-1',
          seq,
        },
      }),
      code: 'stream_cursor_mismatch',
    },
    {
      label: 'cursor gap',
      event: (seq) => ({
        kind: 'delta',
        delta: {},
        cursor: { streamId: 'session.transcript:1', epoch: 'stream-1', seq },
      }),
      code: 'stream_cursor_gap',
    },
    {
      label: 'out of order',
      event: (seq) => ({
        kind: 'delta',
        delta: {},
        cursor: { streamId: 'session.transcript:1', epoch: 'stream-1', seq },
      }),
      code: 'stream_cursor_out_of_order',
    },
  ];
  for (const entry of cases) {
    const fixture = streamFixture();
    await fixture.client.handshake();
    const subscription = await fixture.client.openStream({
      method: 'sessions.follow',
      params: { topic: 'session.transcript' },
      onEvent: () => {},
      onInvalidated: (error) => fixture.invalidations.push(error),
    });
    const base = { streamId: 'session.transcript:1', epoch: 'stream-1' };
    if (entry.label === 'out of order') {
      fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
        kind: 'delta', delta: {}, cursor: { ...base, seq: 1 },
      }));
      await settleStream();
      fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
        kind: 'delta', delta: {}, cursor: { ...base, seq: 2 },
      }));
      await settleStream();
      fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
        kind: 'delta', delta: {}, cursor: { ...base, seq: 1 },
      }));
    } else {
      fixture.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
        kind: 'delta', delta: {}, cursor: { ...base, seq: 1 },
      }));
      await settleStream();
      fixture.transport.emit(streamFrame(
        TEST_SUBSCRIPTION,
        entry.event(entry.label === 'cursor gap' ? 3 : 2),
      ));
    }
    await settleStream();
    assert.equal(subscription.closed, true, entry.label);
    assert.ok(
      fixture.failures.some((error) => error.protocolCode === entry.code),
      `${entry.label}: ${fixture.failures.map((error) => error.protocolCode).join(',')}`,
    );
    assert.equal(fixture.invalidations.length, 1, entry.label);
    await assert.rejects(
      subscription.ack({ ...base, seq: 1 }),
      ProtocolAdapterError,
      entry.label,
    );
  }

  const callbackFailure = streamFixture(async () => {
    throw new Error('callback rejected');
  });
  await callbackFailure.client.handshake();
  const failedSubscription = await callbackFailure.client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript' },
    onEvent: (event) => callbackFailure.onEvent?.({ ...event }),
    onInvalidated: (error) => callbackFailure.invalidations.push(error),
  });
  const cursor = { streamId: 'session.transcript:1', epoch: 'stream-1', seq: 1 };
  callbackFailure.transport.emit(streamFrame(TEST_SUBSCRIPTION, {
    kind: 'snapshot', page: {}, final: true, cursor,
  }));
  await settleStream();
  assert.equal(failedSubscription.closed, true);
  assert.ok(
    callbackFailure.failures.some((error) => error.protocolCode === 'stream_callback_failed'),
  );
  assert.equal(
    callbackFailure.transport.sent.some((message) => message.type === 'stream.ack'),
    false,
  );

  const malformed = streamFixture();
  await malformed.client.handshake();
  const malformedSubscription = await malformed.client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript' },
    onEvent: () => {},
    onInvalidated: (error) => malformed.invalidations.push(error),
  });
  malformed.transport.emit(streamFrame(TEST_SUBSCRIPTION, { kind: 'delta' }));
  await settleStream();
  assert.equal(malformedSubscription.closed, true);
  assert.equal(malformed.failures.length, 1);
  assert.equal(malformed.invalidations.length, 1);
});

async function assertFatalSubscribeFailure(
  followResult: (message: Record<string, unknown>, call: number) => unknown,
  expectedProtocolCode: string,
): Promise<void> {
  const fixture = streamFixture(undefined, followResult);
  await fixture.client.handshake();
  const first = await fixture.client.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript' },
    onEvent: () => {},
    onInvalidated: (error) => fixture.invalidations.push(error),
  });
  const sentBeforeFailure = fixture.transport.sent.length;
  await assert.rejects(
    fixture.client.openStream({
      method: 'sessions.follow',
      params: { topic: 'session.transcript' },
      onEvent: () => {},
    }),
    (error: unknown) =>
      error instanceof ProtocolAdapterError &&
      error.code === 'protocol_incompatible' &&
      error.protocolCode === expectedProtocolCode,
  );
  await settleStream();
  assert.equal(first.closed, true);
  assert.equal(fixture.transport.sent.length, sentBeforeFailure + 1);
  assert.deepEqual(
    fixture.failures.map((error) => error.protocolCode),
    [expectedProtocolCode],
  );
  assert.deepEqual(
    fixture.invalidations.map((error) => error.protocolCode),
    [expectedProtocolCode],
  );

  const sentAfterFailure = fixture.transport.sent.length;
  await assert.rejects(
    fixture.client.openStream({
      method: 'sessions.follow',
      params: { topic: 'session.transcript' },
      onEvent: () => {},
    }),
    (error: unknown) =>
      error instanceof ProtocolAdapterError && error.code === 'protocol_incompatible',
  );
  assert.equal(fixture.transport.sent.length, sentAfterFailure);
}

test('wrong-topic subscribe results fail closed and invalidate active streams', async () => {
  await assertFatalSubscribeFailure(
    (message, call) => ({
      v: 1,
      type: 'response',
      replyTo: message.requestId,
      ok: true,
      result: {
        subscriptionId:
          call === 1 ? TEST_SUBSCRIPTION : '33333333-3333-4333-8333-333333333333',
        topic: call === 1 ? 'session.transcript' : 'session.other',
        mode: 'snapshot_first',
      },
    }),
    'invalid_subscribe_result',
  );
});

test('duplicate subscription registrations fail closed and invalidate active streams', async () => {
  await assertFatalSubscribeFailure(
    (message) => ({
      v: 1,
      type: 'response',
      replyTo: message.requestId,
      ok: true,
      result: {
        subscriptionId: TEST_SUBSCRIPTION,
        topic: 'session.transcript',
        mode: 'snapshot_first',
      },
    }),
    'duplicate_subscription_id',
  );
});

test('protocol client sends validated upload binary frames and fails closed on inbound or malformed binary', async () => {
  const transport = new ProtocolTestTransport();
  const failures: ProtocolAdapterError[] = [];
  transport.responder = (message) => {
    if (message.type === 'hello') return welcome(message);
    if (message.type === 'request' && message.method === 'capability.list') {
      return {
        v: 1,
        type: 'response',
        replyTo: message.requestId,
        ok: true,
        result: {
          capabilities: [{
            id: 'core.attachments',
            revision: 1,
            support: 'supported',
            methods: [{
              name: 'attachments.upload.begin',
              revision: 1,
              safety: 'operation',
            }],
          }],
          capabilitySetDigest: DIGEST,
        },
      };
    }
    return null;
  };
  const client = testClient(transport, (error) => failures.push(error));
  await client.handshake();
  const payload = Buffer.from('abc');
  const encoded = encodeBinaryTransferFrame({
    transferId: '00000000-0000-4000-8000-000000000001',
    kind: 'upload',
    offset: 0,
    sha256: Buffer.from(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      'hex',
    ),
    payload,
  });
  await client.sendBinary(encoded);
  assert.equal(transport.binarySent.length, 1);
  assert.deepEqual(transport.binarySent[0], encoded);

  await assert.rejects(client.sendBinary(encoded.slice(0, 63)), ProtocolAdapterError);
  const download = encodeBinaryTransferFrame({
    transferId: '00000000-0000-4000-8000-000000000001',
    kind: 'download',
    offset: 0,
    sha256: Buffer.from(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      'hex',
    ),
    payload,
  });
  await assert.rejects(client.sendBinary(download), ProtocolAdapterError);
  assert.equal(transport.binarySent.length, 1);

  transport.emitRaw(encoded);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(failures.length, 1);
  await assert.rejects(client.request('sessions.list', {}), ProtocolAdapterError);
});

test('handshake rejects when a fatal frame follows the capability response in one payload', async () => {
  const transport = new ProtocolTestTransport();
  const failures: ProtocolAdapterError[] = [];
  transport.responder = (message) => {
    if (message.type === 'hello') return welcome(message);
    if (message.type === 'request' && message.method === 'capability.list') {
      return concatFrames(
        {
          v: 1,
          type: 'response',
          replyTo: message.requestId,
          ok: true,
          result: {
            capabilities: [{
              id: 'core.sessions',
              revision: 1,
              support: 'supported',
              methods: [{ name: 'sessions.list', revision: 1, safety: 'read' }],
            }],
            capabilitySetDigest: DIGEST,
          },
        },
        {
          v: 1,
          type: 'response',
          replyTo: '99999999-9999-4999-8999-999999999999',
          ok: true,
          result: {},
        },
      );
    }
    return null;
  };
  const client = testClient(transport, (error) => failures.push(error));
  let handshakeError: unknown;
  await assert.rejects(
    client.handshake(),
    (error: unknown) => {
      handshakeError = error;
      return error instanceof ProtocolAdapterError && error.code === 'protocol_incompatible';
    },
  );
  assert.equal(failures.length, 1);
  assert.equal(handshakeError, failures[0]);
  const sent = transport.sent.length;
  await assert.rejects(client.request('sessions.list', {}), ProtocolAdapterError);
  assert.equal(transport.sent.length, sent);
});
