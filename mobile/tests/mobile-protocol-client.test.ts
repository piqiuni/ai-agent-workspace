import assert from 'node:assert/strict';
import test from 'node:test';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import { createMobileProtocolClientFactory } from '../src/transport/mobileProtocolClient';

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

class ProtocolTestTransport {
  readonly sent: Record<string, unknown>[] = [];
  readonly #frameListeners = new Set<(payload: Uint8Array) => void>();
  readonly #closeListeners = new Set<(event: { code: string }) => void>();
  responder: (message: Record<string, unknown>) => unknown = () => null;
  closed = false;

  async send(payload: Uint8Array): Promise<void> {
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
      queueMicrotask(() => {
        for (const listener of this.#frameListeners) listener(frame(response));
      });
    }
  }

  onFrame(listener: (payload: Uint8Array) => void): () => void {
    this.#frameListeners.add(listener);
    return () => this.#frameListeners.delete(listener);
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
  assert.equal(result.gatewayVersion, '0.1.73');
  assert.deepEqual(result.features, ['snapshot-first']);
  assert.deepEqual(result.capabilities, [
    {
      id: 'core.sessions',
      revision: 1,
      support: 'supported',
      methods: ['sessions.list'],
    },
    {
      id: 'core.tasks',
      revision: 2,
      support: 'unknown',
      methods: ['tasks.read'],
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
