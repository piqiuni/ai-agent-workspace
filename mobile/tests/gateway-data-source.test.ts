import assert from 'node:assert/strict';
import test from 'node:test';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import { RelayTransportError } from '../src/transport/relay/relayTransport';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import { initialConnectionState } from '../src/features/connect/connectionState';
import {
  deriveGatewaySource,
  GatewaySourceError,
  GatewaySourceInvalidationHub,
  normalizeGatewaySourceError,
  offlinePartitionForGatewaySource,
  type GatewayStreamCursor,
  type GatewaySourceProjectionInput,
} from '../src/features/connect/gatewaySource';
import { gatewaySourceInvalidationForTransition } from '../src/features/connect/gatewaySourceTransitions';
import type {
  ApprovedGatewayRecord,
  ConnectionState,
  PairingSessionView,
} from '../src/features/connect/types';
import {
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  FakeScheduler,
  DEVICE_ID,
  GATEWAY_ID,
  NOW,
  ROUTE_ID,
  approvedRecord,
  controllerFor,
} from './connect-test-helpers';

const CONNECTION_ID = '55555555-5555-4555-8555-555555555555';
const USER_SCOPE = `usr:v1:${'e'.repeat(64)}`;
const OTHER_USER_SCOPE = `usr:v1:${'f'.repeat(64)}`;
const OPERATIONS = {
  request: async () => {
    throw new Error('demo must not issue gateway requests');
  },
  openStream: async () => {
    throw new Error('demo must not open gateway streams');
  },
};

function projection(
  overrides: Partial<GatewaySourceProjectionInput> = {},
): GatewaySourceProjectionInput {
  return {
    recordsLoaded: true,
    metadataStorageState: 'ready',
    selectedRecord: null,
    connection: initialConnectionState,
    pairingStatus: 'idle',
    pairingError: null,
    pairingView: null,
    pairingFailureView: null,
    demoSelected: false,
    ...overrides,
  };
}

function pairingView(): PairingSessionView {
  return {
    gatewayId: GATEWAY_ID,
    gatewayName: 'Studio PC',
    gatewayFingerprint: 'a'.repeat(64),
    deviceId: DEVICE_ID,
    requestId: 'mpr:v1:33333333-3333-4333-8333-333333333333',
    expiresAt: NOW + 60_000,
    routes: [{ kind: 'relay', origin: 'wss://relay.example.com', routeId: ROUTE_ID }],
    requestedGrants: [],
    hardwareBacked: false,
    biometricRequired: false,
    keyProtection: 'os-keystore-wrapped-software',
  };
}

async function readyStack() {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const record = await approvedRecord(security, store, clock.now);
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  const scheduler = new FakeScheduler(clock);
  const controller = controllerFor(
    record,
    security,
    relay,
    e2ee,
    protocol,
    scheduler,
    clock,
    store,
  );
  return { record, relay, protocol, scheduler, controller };
}

function readyProjection(
  record: ApprovedGatewayRecord,
  connection: ConnectionState,
): GatewaySourceProjectionInput {
  return projection({
    selectedRecord: record,
    connection,
    pairingStatus: 'approved',
  });
}

test('unpaired idle is real-not-ready and demo requires explicit user selection', async () => {
  const unpaired = deriveGatewaySource(projection(), OPERATIONS);
  assert.equal(unpaired.mode, 'real-not-ready');
  if (unpaired.mode === 'real-not-ready') assert.equal(unpaired.reason, 'no-gateway');
  assert.equal('request' in unpaired, false);

  const source = deriveGatewaySource(
    projection({ demoSelected: true }),
    OPERATIONS,
  );
  assert.equal(source.mode, 'demo');
  assert.equal(source.gateway, null);
  assert.equal(source.deviceId, null);
  assert.equal(source.instanceMarker, 'demo');
  assert.deepEqual(source.cacheScope, { kind: 'do-not-persist', readOnly: true });
  assert.equal('request' in source, false);
  assert.equal('openStream' in source, false);
  const demoPartition = offlinePartitionForGatewaySource(source);
  assert.match(demoPartition.gatewayId, /^do-not-persist-[0-9a-f]{16}$/);
  assert.match(demoPartition.userId, /^do-not-persist-[0-9a-f]{16}$/);

  const loading = deriveGatewaySource(projection({ recordsLoaded: false }), OPERATIONS);
  assert.equal(loading.mode, 'real-not-ready');
  assert.equal(loading.reason, 'initializing');
  const unavailable = deriveGatewaySource(
    projection({ metadataStorageState: 'unavailable' }),
    OPERATIONS,
  );
  assert.equal(unavailable.mode, 'real-not-ready');
  assert.equal(unavailable.reason, 'metadata-unavailable');
});

test('pairing refusal and revocation stay in real mode and never become demo', () => {
  const pending = deriveGatewaySource(
    projection({
      pairingStatus: 'pending',
      pairingView: pairingView(),
    }),
    OPERATIONS,
  );
  assert.equal(pending.mode, 'real-not-ready');
  assert.equal(pending.reason, 'pairing-pending');
  assert.equal(pending.gateway?.id, GATEWAY_ID);
  assert.equal(pending.deviceId, DEVICE_ID);
  assert.equal(pending.instanceMarker, 'gw-11111111/dev-44444444');

  const refused = deriveGatewaySource(
    projection({
      pairingStatus: 'error',
      pairingError: 'pairing_denied',
      pairingFailureView: pairingView(),
    }),
    OPERATIONS,
  );
  assert.equal(refused.mode, 'real-not-ready');
  assert.equal(refused.reason, 'pairing-refused');
  assert.equal(refused.error?.code, 'permission-denied');
  assert.equal(refused.instanceMarker, 'gw-11111111/dev-44444444');

  const revoked = deriveGatewaySource(
    projection({
      pairingStatus: 'error',
      pairingError: 'pairing_revoked',
      pairingFailureView: pairingView(),
    }),
    OPERATIONS,
  );
  assert.equal(revoked.mode, 'real-not-ready');
  assert.equal(revoked.reason, 'revoked');
  assert.equal(revoked.error?.code, 'revoked');
});

test('ready GatewaySource carries identity, epoch, capability revisions/safety and trusted cache scope', async () => {
  const stack = await readyStack();
  const state = await stack.controller.connect();
  const source = deriveGatewaySource(
    readyProjection(stack.record, state),
    {
      request: (method, params, options) => stack.controller.request(method, params, options),
      openStream: (input) => stack.controller.openStream(input),
    },
  );
  assert.equal(source.mode, 'real-ready');
  if (source.mode !== 'real-ready') return;
  assert.equal(source.gateway.id, GATEWAY_ID);
  assert.equal(source.deviceId, DEVICE_ID);
  assert.deepEqual(source.connection, {
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    connectionId: CONNECTION_ID,
    connectionEpoch: 'connection-epoch-1',
    capabilitySetDigest: 'd'.repeat(64),
    userScope: USER_SCOPE,
    protocolVersion: 1,
    gatewayVersion: '0.1.73',
    routeKind: 'relay',
    authenticatedAt: NOW,
  });
  assert.equal(source.instanceMarker, 'gw-11111111/dev-44444444/conn-55555555');
  assert.deepEqual(source.cacheScope, {
    kind: 'trusted-read-only',
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    connectionEpoch: 'connection-epoch-1',
    userScope: USER_SCOPE,
    readOnly: true,
  });
  assert.deepEqual(source.capabilities[0]?.methods, [
    { name: 'sessions.list', revision: 1, safety: 'read' },
    { name: 'sessions.follow', revision: 1, safety: 'stream' },
    { name: 'sessions.send', revision: 1, safety: 'operation' },
  ]);
  assert.deepEqual(offlinePartitionForGatewaySource(source), {
    gatewayId: GATEWAY_ID,
    userId: USER_SCOPE,
  });

  let seen: unknown;
  stack.protocol.requestHandler = (request) => {
    seen = request;
    return { sessions: [{ id: 'session-1' }] };
  };
  assert.deepEqual(
    await source.request('sessions.list', { limit: 10 }),
    { sessions: [{ id: 'session-1' }] },
  );
  assert.equal((seen as { method: string }).method, 'sessions.list');

  await assert.rejects(
    source.request('tasks.read', {}),
    (error: unknown) =>
      error instanceof GatewaySourceError &&
      error.code === 'unsupported-capability',
  );
  await assert.rejects(
    source.openStream({
      method: 'sessions.list',
      params: { topic: 'session.transcript' },
      onEvent: () => {},
    }),
    (error: unknown) =>
      error instanceof GatewaySourceError && error.code === 'unsupported-method',
  );
  await stack.controller.dispose();
});

test('streams use the negotiated stream method and ack/resync callbacks flow through', async () => {
  const stack = await readyStack();
  const state = await stack.controller.connect();
  const source = deriveGatewaySource(
    readyProjection(stack.record, state),
    {
      request: (method, params, options) => stack.controller.request(method, params, options),
      openStream: (input) => stack.controller.openStream(input),
    },
  );
  assert.equal(source.mode, 'real-ready');
  if (source.mode !== 'real-ready') return;
  const opened: {
    value?: {
      method: string;
      params: Readonly<Record<string, unknown>>;
      input: Parameters<NonNullable<typeof stack.protocol.streamHandler>>[0];
    };
  } = {};
  let acked: unknown = null;
  let closed = false;
  stack.protocol.streamHandler = async (input) => {
    opened.value = { method: input.method, params: input.params, input };
    return Object.freeze({
      subscriptionId: '22222222-2222-4222-8222-222222222222',
      topic: 'session.transcript',
      mode: 'snapshot_first' as const,
      get closed() {
        return closed;
      },
      async ack(cursor: GatewayStreamCursor) {
        acked = cursor;
      },
      async close() {
        closed = true;
      },
    });
  };
  const events: string[] = [];
  const subscription = await source.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript', target: { kind: 'session', id: 's-1' } },
    onEvent: (event) => {
      events.push(event.kind);
    },
  });
  assert.equal(opened.value?.method, 'sessions.follow');
  assert.equal(opened.value?.params.topic, 'session.transcript');
  const cursor = { streamId: 'session.transcript:s-1', epoch: 'epoch-1', seq: 1 };
  await opened.value?.input.onEvent({
    kind: 'snapshot',
    page: { messages: [] },
    final: true,
    cursor,
  });
  await subscription.ack(cursor);
  assert.deepEqual(acked, cursor);
  await subscription.close();
  assert.equal(closed, true);
  assert.deepEqual(events, ['snapshot']);
  await stack.controller.dispose();
});

test('offline, auth rejection, incompatibility and revoked remain real with normalized causes', async () => {
  const offlineStack = await readyStack();
  await offlineStack.controller.connect();
  const readyBeforeOffline = deriveGatewaySource(
    readyProjection(offlineStack.record, offlineStack.controller.getState()),
    OPERATIONS,
  );
  assert.equal(readyBeforeOffline.mode, 'real-ready');
  if (readyBeforeOffline.mode !== 'real-ready') return;
  assert.equal(readyBeforeOffline.cacheScope.kind, 'trusted-read-only');
  await offlineStack.controller.disconnect();
  const offline = deriveGatewaySource(
    {
      ...readyProjection(offlineStack.record, offlineStack.controller.getState()),
      retainedCacheScope:
        readyBeforeOffline.cacheScope.kind === 'trusted-read-only'
          ? readyBeforeOffline.cacheScope
          : null,
    },
    OPERATIONS,
  );
  assert.equal(offline.mode, 'real-not-ready');
  if (offline.mode === 'real-not-ready') {
    assert.equal(offline.reason, 'offline');
    assert.equal(offline.error?.code, 'offline');
    assert.equal(offline.cacheScope.kind, 'trusted-read-only');
    if (offline.cacheScope.kind === 'trusted-read-only') {
      assert.equal(offline.cacheScope.userScope, USER_SCOPE);
    }
  }
  await offlineStack.controller.dispose();

  const authStack = await readyStack();
  authStack.relay.failuresRemaining = 1;
  authStack.relay.failure = new RelayTransportError('join_rejected');
  await authStack.controller.connect();
  const auth = deriveGatewaySource(
    readyProjection(authStack.record, authStack.controller.getState()),
    OPERATIONS,
  );
  assert.equal(auth.mode, 'real-not-ready');
  if (auth.mode === 'real-not-ready') assert.equal(auth.reason, 'auth-rejected');
  await authStack.controller.dispose();

  const incompatibleStack = await readyStack();
  incompatibleStack.protocol.error = new ProtocolAdapterError('protocol_incompatible');
  await incompatibleStack.controller.connect();
  const incompatible = deriveGatewaySource(
    readyProjection(incompatibleStack.record, incompatibleStack.controller.getState()),
    OPERATIONS,
  );
  assert.equal(incompatible.mode, 'real-not-ready');
  if (incompatible.mode === 'real-not-ready') {
    assert.equal(incompatible.reason, 'incompatible');
    assert.equal(incompatible.error?.code, 'incompatible');
  }
  await incompatibleStack.controller.dispose();

  const revokedStack = await readyStack();
  await revokedStack.controller.connect();
  revokedStack.relay.channels[0]?.serverClose({ code: 4012, reason: 'access_revoked' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const revoked = deriveGatewaySource(
    readyProjection(revokedStack.record, revokedStack.controller.getState()),
    OPERATIONS,
  );
  assert.equal(revoked.mode, 'real-not-ready');
  if (revoked.mode === 'real-not-ready') {
    assert.equal(revoked.reason, 'revoked');
    assert.equal(revoked.error?.code, 'revoked');
  }
  await revokedStack.controller.dispose();
});

test('error normalization distinguishes permission, unsupported, incompatible and revoked', () => {
  const permission = normalizeGatewaySourceError(
    new ProtocolAdapterError('protocol_failed', { protocolCode: 'forbidden' }),
  );
  assert.equal(permission.code, 'permission-denied');
  const unsupported = normalizeGatewaySourceError(
    new ProtocolAdapterError('protocol_failed', { protocolCode: 'unsupported_capability' }),
  );
  assert.equal(unsupported.code, 'unsupported-capability');
  const revoked = normalizeGatewaySourceError(
    new ProtocolAdapterError('authorization_revoked', {
      protocolCode: 'authorization_revoked',
      safeToRetrySameOperation: false,
    }),
  );
  assert.equal(revoked.code, 'revoked');
  const incompatible = normalizeGatewaySourceError(
    new ProtocolAdapterError('protocol_incompatible'),
  );
  assert.equal(incompatible.code, 'incompatible');
  const offline = normalizeGatewaySourceError(
    new RelayTransportError('counterpart_offline'),
  );
  assert.equal(offline.code, 'offline');
  assert.equal(offline.safeToRetrySameOperation, true);
});

test('real permission and empty results stay distinct and never fall back to demo', async () => {
  const stack = await readyStack();
  const state = await stack.controller.connect();
  const source = deriveGatewaySource(
    readyProjection(stack.record, state),
    {
      request: (method, params, options) => stack.controller.request(method, params, options),
      openStream: (input) => stack.controller.openStream(input),
    },
  );
  assert.equal(source.mode, 'real-ready');
  if (source.mode !== 'real-ready') return;
  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', { protocolCode: 'forbidden' });
  };
  let returnedValue = false;
  try {
    const value = await source.request('sessions.list', {});
    returnedValue = value !== undefined;
  } catch (error) {
    assert.equal(
      error instanceof GatewaySourceError && error.code === 'permission-denied',
      true,
    );
  }
  assert.equal(returnedValue, false);
  assert.equal(source.mode, 'real-ready');

  stack.protocol.requestHandler = () => ({ sessions: [] });
  assert.deepEqual(await source.request('sessions.list', {}), { sessions: [] });
  await stack.controller.disconnect();
  const disconnected = deriveGatewaySource(
    readyProjection(stack.record, stack.controller.getState()),
    OPERATIONS,
  );
  assert.equal(disconnected.mode, 'real-not-ready');
  assert.equal('request' in disconnected, false);
  await stack.controller.dispose();
});

test('invalidation hub notifies listeners once and isolates callback failures', () => {
  const hub = new GatewaySourceInvalidationHub();
  const seen: string[] = [];
  hub.subscribe(() => {
    throw new Error('consumer failure');
  });
  const unsubscribe = hub.subscribe((event) => seen.push(event.reason));
  const previousConnection = {
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    connectionId: CONNECTION_ID,
    connectionEpoch: 'connection-epoch-1',
    capabilitySetDigest: 'd'.repeat(64),
    protocolVersion: 1 as const,
    gatewayVersion: '0.1.73',
    routeKind: 'relay' as const,
    authenticatedAt: NOW,
  };
  hub.emit({
    reason: 'revoked',
    error: new GatewaySourceError({ code: 'revoked' }),
    previousConnection,
  });
  assert.deepEqual(seen, ['revoked']);
  unsubscribe();
  hub.emit({
    reason: 'switched',
    error: new GatewaySourceError({ code: 'not-ready' }),
    previousConnection,
  });
  assert.deepEqual(seen, ['revoked']);
});

test('connection transitions invalidate old ready handles for disconnect, revoke, switch and replace', async () => {
  const stack = await readyStack();
  const readyState = await stack.controller.connect();
  const readySource = deriveGatewaySource(
    readyProjection(stack.record, readyState),
    OPERATIONS,
  );
  assert.equal(readySource.mode, 'real-ready');
  if (readySource.mode !== 'real-ready') return;
  const previous = readySource.connection;

  const offline = deriveGatewaySource(
    readyProjection(stack.record, {
      ...readyState,
      phase: 'offline',
      stage: 'idle',
      authenticated: false,
      connectionId: undefined,
      connectionEpoch: undefined,
    }),
    OPERATIONS,
  );
  const offlineEvent = gatewaySourceInvalidationForTransition(previous, offline);
  assert.equal(offlineEvent?.reason, 'offline');
  assert.equal(offlineEvent?.error.code, 'offline');
  assert.equal(offlineEvent?.previousConnection.connectionId, CONNECTION_ID);

  const revoked = deriveGatewaySource(
    readyProjection(stack.record, {
      ...readyState,
      phase: 'revoked',
      stage: 'closed',
      authenticated: false,
      deviceStatus: 'revoked',
      connectionId: undefined,
      connectionEpoch: undefined,
      failure: { code: 'device_revoked', retryable: false, at: NOW },
    }),
    OPERATIONS,
  );
  const revokedEvent = gatewaySourceInvalidationForTransition(previous, revoked);
  assert.equal(revokedEvent?.reason, 'revoked');
  assert.equal(revokedEvent?.error.code, 'revoked');

  const replaced = deriveGatewaySource(
    readyProjection(stack.record, {
      ...readyState,
      connectionId: '66666666-6666-4666-8666-666666666666',
    }),
    OPERATIONS,
  );
  assert.equal(gatewaySourceInvalidationForTransition(previous, replaced)?.reason, 'replaced');

  const demo = deriveGatewaySource(projection({ demoSelected: true }), OPERATIONS);
  assert.equal(gatewaySourceInvalidationForTransition(previous, demo)?.reason, 'switched');
  await stack.controller.dispose();
});

test('trusted cache partitions use authenticated userScope and isolate reassigned users and devices', async () => {
  const stack = await readyStack();
  const state = await stack.controller.connect();
  const userA = deriveGatewaySource(
    readyProjection(stack.record, state),
    OPERATIONS,
  );
  const userB = deriveGatewaySource(
    readyProjection(stack.record, { ...state, userScope: OTHER_USER_SCOPE }),
    OPERATIONS,
  );
  assert.equal(userA.mode, 'real-ready');
  assert.equal(userB.mode, 'real-ready');
  if (userA.mode !== 'real-ready' || userB.mode !== 'real-ready') return;
  assert.equal(userA.cacheScope.kind, 'trusted-read-only');
  assert.equal(userB.cacheScope.kind, 'trusted-read-only');
  if (
    userA.cacheScope.kind === 'trusted-read-only' &&
    userB.cacheScope.kind === 'trusted-read-only'
  ) {
    assert.equal(userA.cacheScope.userScope, USER_SCOPE);
    assert.notEqual(userA.cacheScope.userScope, userB.cacheScope.userScope);
    assert.equal(offlinePartitionForGatewaySource(userA).userId, USER_SCOPE);
    assert.equal(offlinePartitionForGatewaySource(userB).userId, OTHER_USER_SCOPE);
  }

  const withoutScope = deriveGatewaySource(
    readyProjection(stack.record, { ...state, userScope: undefined }),
    OPERATIONS,
  );
  assert.equal(withoutScope.mode, 'real-ready');
  if (withoutScope.mode === 'real-ready') {
    assert.equal(withoutScope.cacheScope.kind, 'do-not-persist');
    const partitionA = offlinePartitionForGatewaySource(withoutScope);
    assert.match(partitionA.gatewayId, /^do-not-persist-[0-9a-f]{16}$/);
    assert.match(partitionA.userId, /^do-not-persist-[0-9a-f]{16}$/);
    const partitionClone = offlinePartitionForGatewaySource({ ...withoutScope });
    assert.notDeepEqual(
      partitionA,
      partitionClone,
      'untrusted source instances must not share a process-memory partition',
    );
    assert.deepEqual(
      offlinePartitionForGatewaySource(withoutScope),
      partitionA,
      'a stable source object keeps one partition for its component lifetime',
    );
    const partitionB = offlinePartitionForGatewaySource({
      ...withoutScope,
      deviceId: 'dev:v1:other-device',
      instanceMarker: 'gw-other/dev-other',
    });
    assert.notDeepEqual(partitionA, partitionB);
    assert.notEqual(partitionA.gatewayId, partitionB.gatewayId);
    assert.notEqual(partitionA.userId, partitionB.userId);
  }
  const invalidScope = deriveGatewaySource(
    readyProjection(stack.record, { ...state, userScope: 'raw-user-id' }),
    OPERATIONS,
  );
  assert.equal(invalidScope.mode, 'real-ready');
  if (invalidScope.mode === 'real-ready') {
    assert.equal(invalidScope.cacheScope.kind, 'do-not-persist');
  }

  const retained = userA.cacheScope;
  const retainedOffline = deriveGatewaySource(
    {
      ...readyProjection(stack.record, state),
      connection: {
        ...state,
        phase: 'offline',
        stage: 'idle',
        authenticated: false,
        connectionId: undefined,
        connectionEpoch: undefined,
      },
      retainedCacheScope: retained.kind === 'trusted-read-only' ? retained : null,
    },
    OPERATIONS,
  );
  assert.equal(retainedOffline.cacheScope.kind, 'trusted-read-only');
  if (retainedOffline.cacheScope.kind === 'trusted-read-only') {
    assert.equal(retainedOffline.cacheScope.userScope, USER_SCOPE);
  }

  const reassigned = deriveGatewaySource(
    {
      ...readyProjection(stack.record, state),
      connection: {
        ...state,
        phase: 'offline',
        stage: 'idle',
        authenticated: false,
        userScope: OTHER_USER_SCOPE,
        connectionId: undefined,
        connectionEpoch: undefined,
      },
      retainedCacheScope: retained.kind === 'trusted-read-only' ? retained : null,
    },
    OPERATIONS,
  );
  assert.equal(reassigned.cacheScope.kind, 'do-not-persist');
  await stack.controller.dispose();
});

test('operation methods require an operationId and ambiguous loss becomes outcome_unknown', async () => {
  const stack = await readyStack();
  const state = await stack.controller.connect();
  const source = deriveGatewaySource(
    readyProjection(stack.record, state),
    {
      request: (method, params, options) => stack.controller.request(method, params, options),
      openStream: (input) => stack.controller.openStream(input),
    },
  );
  assert.equal(source.mode, 'real-ready');
  if (source.mode !== 'real-ready') return;
  const before = stack.protocol.requests.length;
  await assert.rejects(
    source.request('sessions.send', { text: 'hello' }),
    (error: unknown) =>
      error instanceof GatewaySourceError &&
      error.code === 'invalid-params' &&
      error.safeToRetrySameOperation === true,
  );
  assert.equal(stack.protocol.requests.length, before);

  const operationId = '11111111-1111-4111-8111-111111111111';
  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_connection_lost');
  };
  await assert.rejects(
    source.request('sessions.send', { text: 'hello' }, { operationId }),
    (error: unknown) =>
      error instanceof GatewaySourceError &&
      error.code === 'operation-outcome-unknown' &&
      error.safeToRetrySameOperation === false &&
      error.operationId === operationId,
  );
  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'invalid_params',
      safeToRetrySameOperation: true,
    });
  };
  await assert.rejects(
    source.request('sessions.send', { text: 'hello' }, { operationId }),
    (error: unknown) =>
      error instanceof GatewaySourceError && error.code === 'invalid-params',
  );
  await stack.controller.dispose();
});

test('explicit demo selection cannot override a real-ready connection', async () => {
  const stack = await readyStack();
  const state = await stack.controller.connect();
  const source = deriveGatewaySource(
    { ...readyProjection(stack.record, state), demoSelected: true },
    OPERATIONS,
  );
  assert.equal(source.mode, 'real-ready');
  await stack.controller.dispose();
});
