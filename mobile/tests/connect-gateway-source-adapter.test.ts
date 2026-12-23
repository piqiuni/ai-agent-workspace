import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptConnectGatewaySource } from '../src/features/session/connectGatewaySource';
import type { ReadyGatewaySource } from '../src/features/session/gatewaySource';
import { createFixtureSessionGateway } from '../src/features/session/fixtureGateway';
import type { SessionStageGatewayClient } from '../src/features/session/types';
import { createFixtureWorkGateway } from '../src/features/work/fixtureGateway';
import { FIXTURE_GATEWAY_IDENTITY } from '../src/demo/fixtureIdentity';
import type { WorkGatewayClient } from '../src/features/work/types';

const FIXTURE: ReadyGatewaySource = {
  state: 'ready',
  identity: FIXTURE_GATEWAY_IDENTITY,
  work: createFixtureWorkGateway('ready'),
  session: createFixtureSessionGateway('ready'),
  fixtureControls: true,
};

const REAL_CAPABILITIES = [
  {
    id: 'core.sessions',
    revision: 1,
    support: 'supported',
    methods: [
      { name: 'sessions.work.snapshot', revision: 1, safety: 'read' },
      { name: 'sessions.work.follow', revision: 1, safety: 'stream' },
      { name: 'sessions.snapshot', revision: 1, safety: 'read' },
      { name: 'sessions.history', revision: 1, safety: 'read' },
      { name: 'sessions.follow', revision: 1, safety: 'stream' },
      { name: 'sessions.input.snapshot', revision: 1, safety: 'read' },
      { name: 'sessions.send', revision: 1, safety: 'operation' },
      { name: 'sessions.interrupt', revision: 1, safety: 'operation' },
    ],
  },
] as const;

function connection(overrides: Record<string, unknown> = {}) {
  return {
    gatewayId: 'gw:v1:real',
    deviceId: 'device-1',
    connectionId: 'connection-1',
    connectionEpoch: 'epoch-1',
    capabilitySetDigest: 'digest-1',
    protocolVersion: 1,
    gatewayVersion: '1.0.0',
    routeKind: 'relay',
    authenticatedAt: 100,
    ...overrides,
  };
}

test('adapter maps demo and real-not-ready sources without creating real clients', () => {
  let factoryCalls = 0;
  const factories = {
    createWorkClient(): WorkGatewayClient {
      factoryCalls += 1;
      throw new Error('should not create work client');
    },
    createSessionClient(): SessionStageGatewayClient {
      factoryCalls += 1;
      throw new Error('should not create session client');
    },
  };
  assert.equal(
    adaptConnectGatewaySource({ mode: 'demo' }, FIXTURE, factories),
    FIXTURE,
  );
  assert.equal(factoryCalls, 0);

  const notReadyCases: Array<{
    source: Record<string, unknown>;
    reason: string;
    code: string;
  }> = [
    {
      source: { mode: 'real-not-ready', reason: 'revoked', error: null },
      reason: 'revoked',
      code: 'not-ready',
    },
    {
      source: {
        mode: 'real-not-ready',
        reason: 'connecting',
        error: { code: 'auth-rejected' },
      },
      reason: 'auth-rejected',
      code: 'auth-rejected',
    },
    {
      source: {
        mode: 'real-not-ready',
        reason: 'pairing-refused',
        error: { code: 'permission-denied' },
      },
      reason: 'permission-denied',
      code: 'permission-denied',
    },
    {
      source: {
        mode: 'real-not-ready',
        reason: 'suspended',
        error: { code: 'unsupported-capability' },
      },
      reason: 'unsupported',
      code: 'unsupported-capability',
    },
    {
      source: {
        mode: 'real-not-ready',
        reason: 'offline',
        error: { code: 'transport-unavailable' },
      },
      reason: 'offline',
      code: 'transport-unavailable',
    },
    {
      source: { mode: 'real-not-ready', reason: 'metadata-unavailable', error: null },
      reason: 'unknown',
      code: 'not-ready',
    },
    {
      source: { mode: 'real-not-ready', reason: 'no-gateway', error: null },
      reason: 'no-gateway',
      code: 'not-ready',
    },
  ];
  for (const entry of notReadyCases) {
    const adapted = adaptConnectGatewaySource(entry.source, FIXTURE, factories);
    assert.equal(adapted.state, 'not-ready');
    if (adapted.state === 'not-ready') {
      assert.equal(adapted.reason, entry.reason);
      assert.equal(adapted.errorCode, entry.code);
      assert.equal(adapted.previousIdentity, null);
    }
  }
  assert.equal(factoryCalls, 0);

  for (const reason of [
    'initializing',
    'connecting',
    'authenticating',
    'reconnecting',
    'pairing-pending',
    'suspended',
  ] as const) {
    const adapted = adaptConnectGatewaySource(
      { mode: 'real-not-ready', reason, error: null },
      FIXTURE,
      factories,
    );
    assert.equal(adapted.state, 'not-ready');
    if (adapted.state === 'not-ready') {
      assert.equal(adapted.reason, reason);
      assert.equal(adapted.errorCode, 'not-ready');
    }
  }

  const malformed = adaptConnectGatewaySource(null, FIXTURE, factories);
  assert.equal(malformed.state, 'not-ready');
  if (malformed.state === 'not-ready') assert.equal(malformed.reason, 'unknown');
});

test('adapter maps real-ready identity and keeps fixture controls disabled', () => {
  const work = createFixtureWorkGateway('ready');
  const session = createFixtureSessionGateway('ready');
  let receivedWorkSource: unknown = null;
  let receivedSessionSource: unknown = null;
  const source = {
    mode: 'real-ready',
    connection: connection(),
    capabilities: REAL_CAPABILITIES,
    request: async () => ({}),
    openStream: async () => ({}),
    subscribeInvalidation: () => () => undefined,
  };
  const adapted = adaptConnectGatewaySource(source, FIXTURE, {
    createWorkClient(input) {
      receivedWorkSource = input;
      return work;
    },
    createSessionClient(input) {
      receivedSessionSource = input;
      return session;
    },
  });
  assert.equal(adapted.state, 'ready');
  assert.equal(receivedWorkSource, source);
  assert.equal(receivedSessionSource, source);
  if (adapted.state === 'ready') {
    assert.deepEqual(adapted.identity, {
      mode: 'real',
      gatewayId: 'gw:v1:real',
      connectionEpoch: 'epoch-1',
      capabilityDigest: 'digest-1',
      deviceId: 'device-1',
    });
    assert.equal(adapted.work, work);
    assert.equal(adapted.session, session);
    assert.equal(adapted.fixtureControls, false);
  }
});

test('adapter rejects incomplete real-ready sources before creating clients', () => {
  let factoryCalls = 0;
  const factories = {
    createWorkClient(): WorkGatewayClient {
      factoryCalls += 1;
      throw new Error('should not create work client');
    },
    createSessionClient(): SessionStageGatewayClient {
      factoryCalls += 1;
      throw new Error('should not create session client');
    },
  };
  const malformedSources: unknown[] = [
    {
      mode: 'real-ready',
      connection: connection({ protocolVersion: 2 }),
      request: async () => ({}),
      openStream: async () => ({}),
    },
    {
      mode: 'real-ready',
      connection: connection({ routeKind: 'unknown' }),
      request: async () => ({}),
      openStream: async () => ({}),
    },
    {
      mode: 'real-ready',
      connection: connection({ gatewayId: '' }),
      request: async () => ({}),
      openStream: async () => ({}),
    },
    {
      mode: 'real-ready',
      connection: connection(),
      request: async () => ({}),
    },
  ];
  for (const source of malformedSources) {
    const adapted = adaptConnectGatewaySource(source, FIXTURE, factories);
    assert.equal(adapted.state, 'not-ready');
  }
  assert.equal(factoryCalls, 0);
});

test('adapter forwards invalidation reasons and previous connection identity', () => {
  const listeners: Array<(event: unknown) => void> = [];
  const source = {
    mode: 'real-ready',
    connection: connection(),
    capabilities: REAL_CAPABILITIES,
    request: async () => ({}),
    openStream: async () => ({}),
    subscribeInvalidation(callback: (event: unknown) => void) {
      listeners.push(callback);
      return () => listeners.splice(listeners.indexOf(callback), 1);
    },
  };
  const adapted = adaptConnectGatewaySource(source, FIXTURE, {
    createWorkClient: () => FIXTURE.work,
    createSessionClient: () => FIXTURE.session,
  });
  assert.equal(adapted.state, 'ready');
  if (adapted.state !== 'ready' || !adapted.subscribeInvalidation) {
    assert.fail('expected ready source with invalidation');
  }
  const events: unknown[] = [];
  const unsubscribe = adapted.subscribeInvalidation((event) => events.push(event));
  assert.equal(listeners.length, 1);
  const emit = listeners[0];
  assert.ok(emit);
  emit({
    reason: 'revoked',
    error: { code: 'revoked' },
    previousConnection: connection(),
  });
  emit({
    reason: 'transport-unavailable',
    error: { code: 'transport-unavailable' },
    previousConnection: connection({ connectionEpoch: 'epoch-2' }),
  });
  emit({
    reason: 'replaced',
    error: { code: 'transport-unavailable' },
    previousConnection: connection({ gatewayId: 'gw:v1:other' }),
  });
  assert.deepEqual(events, [
    {
      reason: 'revoked',
      previousIdentity: {
        mode: 'real',
        gatewayId: 'gw:v1:real',
        connectionEpoch: 'epoch-1',
        capabilityDigest: 'digest-1',
        deviceId: 'device-1',
      },
    },
    {
      reason: 'offline',
      previousIdentity: {
        mode: 'real',
        gatewayId: 'gw:v1:real',
        connectionEpoch: 'epoch-2',
        capabilityDigest: 'digest-1',
        deviceId: 'device-1',
      },
    },
    {
      reason: 'replaced',
      previousIdentity: {
        mode: 'real',
        gatewayId: 'gw:v1:other',
        connectionEpoch: 'epoch-1',
        capabilityDigest: 'digest-1',
        deviceId: 'device-1',
      },
    },
  ]);
  unsubscribe();
  assert.equal(listeners.length, 0);
});

test('adapter exposes the negotiated binary transport to the real Composer', async () => {
  const requests: Array<{
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly operationId?: string;
  }> = [];
  const binary: Uint8Array[] = [];
  const source = {
    mode: 'real-ready',
    connection: connection(),
    capabilities: REAL_CAPABILITIES,
    request: async (
      method: string,
      params: Readonly<Record<string, unknown>>,
      options?: { readonly operationId?: string },
    ) => {
      requests.push({
        method,
        params,
        ...(options?.operationId ? { operationId: options.operationId } : {}),
      });
      return { accepted: true };
    },
    sendBinary: async (payload: Uint8Array) => {
      binary.push(Uint8Array.from(payload));
    },
    openStream: async () => ({}),
    subscribeInvalidation: () => () => undefined,
  };
  const adapted = adaptConnectGatewaySource(source, FIXTURE, {
    createWorkClient: () => createFixtureWorkGateway('ready'),
    createSessionClient: () => createFixtureSessionGateway('ready'),
  });
  assert.equal(adapted.state, 'ready');
  if (adapted.state !== 'ready') return;
  assert.ok(adapted.composerTransport);
  await adapted.composerTransport.request('attachments.upload.status', {
    uploadId: 'upload-1',
  });
  await adapted.composerTransport.sendBinary?.(Uint8Array.of(1, 2, 3));
  assert.deepEqual(requests[0], {
    method: 'attachments.upload.status',
    params: { uploadId: 'upload-1' },
  });
  assert.deepEqual(binary, [Uint8Array.of(1, 2, 3)]);
});
