import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeSecurityError } from '../src/security/contracts';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  initialConnectionState,
  reduceConnectionState,
} from '../src/features/connect/connectionState';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import { RelayTransportError } from '../src/transport/relay/relayTransport';
import {
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  FakeScheduler,
  DEVICE_ID,
  NOW,
  ROUTE_ID,
  approvedRecord,
  controllerFor,
  validBootstrap,
} from './connect-test-helpers';

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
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
  return { clock, security, store, record, relay, e2ee, protocol, scheduler, controller };
}

test('controller connects Relay -> Noise -> mobile protocol and exposes grants/capabilities', async () => {
  const stack = await readyStack();
  assert.equal(stack.controller.getState().phase, 'offline');
  const state = await stack.controller.connect();
  assert.equal(state.phase, 'ready');
  assert.equal(state.authenticated, true);
  assert.equal(state.deviceStatus, 'active');
  assert.equal(state.gatewayVersion, '0.1.73');
  assert.equal(state.protocolVersion, 1);
  assert.equal(state.capabilities[0]?.id, 'core.sessions');
  assert.ok(state.grants.every((grant) => grant.constraints?.readOnly === true));
  assert.equal(stack.relay.dialCalls, 1);
  assert.equal(stack.e2ee.starts, 1);
  assert.equal(stack.protocol.creates, 1);
  assert.deepEqual(
    stack.controller.getState().diagnostics.map((entry) => entry.code),
    [
      'gateway_selected',
      'connect_started',
      'gateway_verified',
      'relay_joined',
      'e2ee_established',
      'protocol_ready',
    ],
  );
  assert.equal(
    JSON.stringify(await stack.store.list()).includes('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'),
    false,
  );
  await stack.controller.dispose();
});

test('wrong Windows fingerprint blocks before any Relay connection', async () => {
  const stack = await readyStack();
  stack.security.verifyFailure = new NativeSecurityError('gateway_verification_failed');
  const state = await stack.controller.connect();
  assert.equal(state.phase, 'auth-rejected');
  assert.equal(state.failure?.code, 'gateway_fingerprint_mismatch');
  assert.equal(stack.relay.dialCalls, 0);
  assert.equal(stack.e2ee.starts, 0);
  await stack.controller.dispose();
});

test('post-connect metadata cleanup failure stays connected and is reported for retry', async () => {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const seedStore = new InMemoryConnectionMetadataStore();
  const record = await approvedRecord(security, seedStore, clock.now);
  class FailingUpdateStore extends InMemoryConnectionMetadataStore {
    override async updateLastConnectedAt(
      _recordId: string,
      _at: number,
    ): Promise<null> {
      throw new Error('connection_store_cleanup_pending');
    }
  }
  let reported = 0;
  const controller = controllerFor(
    record,
    security,
    new FakeRelayDialer(),
    new FakeE2eeFactory(),
    new FakeProtocolFactory(),
    new FakeScheduler(clock),
    clock,
    new FailingUpdateStore(),
    () => {
      reported += 1;
    },
  );
  const state = await controller.connect();
  assert.equal(state.phase, 'ready');
  assert.equal(reported, 1);
  await controller.dispose();
});

test('Relay rejection and incompatible protocol are terminal without insecure fallback', async () => {
  const rejected = await readyStack();
  rejected.relay.failuresRemaining = 1;
  rejected.relay.failure = new RelayTransportError('join_rejected');
  const rejectedState = await rejected.controller.connect();
  assert.equal(rejectedState.phase, 'auth-rejected');
  assert.equal(rejectedState.failure?.code, 'relay_join_rejected');
  assert.equal(rejected.e2ee.starts, 0);

  const incompatible = await readyStack();
  incompatible.protocol.error = new ProtocolAdapterError('protocol_incompatible');
  const incompatibleState = await incompatible.controller.connect();
  assert.equal(incompatibleState.phase, 'incompatible');
  assert.equal(incompatibleState.failure?.code, 'protocol_incompatible');
  await rejected.controller.dispose();
  await incompatible.controller.dispose();
});

test('Relay control-plane unavailability backs off and reconnects without terminal rejection', async () => {
  const stack = await readyStack();
  stack.relay.failuresRemaining = 1;
  stack.relay.failure = new RelayTransportError('control_unavailable');
  let state = await stack.controller.connect();
  assert.equal(state.phase, 'reconnecting');
  assert.equal(state.failure?.code, 'relay_control_unavailable');
  assert.equal(state.failure?.retryable, true);
  assert.equal(state.nextReconnectAt, NOW + 700);
  assert.equal(stack.scheduler.runNext(), true);
  await settle();
  state = stack.controller.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(stack.relay.dialCalls, 2);
  await stack.controller.dispose();
});

test('disconnect during a pending dial force-closes the late Relay channel', async () => {
  const stack = await readyStack();
  stack.relay.deferredDial = true;
  const connecting = stack.controller.connect();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stack.relay.dialCalls, 1);
  assert.ok(stack.relay.dialInputs[0]?.signal instanceof AbortSignal);
  await stack.controller.disconnect();
  stack.relay.resolveDeferredDial();
  await connecting;
  await settle();
  assert.equal(stack.relay.channels.length, 1);
  assert.deepEqual(stack.relay.channels[0]?.closeCalls.at(-1), {
    code: 1000,
    reason: 'attempt_aborted',
  });
  assert.equal(stack.controller.getState().phase, 'offline');
  await stack.controller.dispose();
});

test('controller rotates Relay credentials before expiry and applies the signed descriptor natively', async () => {
  const stack = await readyStack();
  stack.security.relayCredentialStatus = {
    state: 'valid',
    epoch: 1,
    expiresAt: NOW + 10 * 60_000,
    recoveryEpoch: 1,
    recoveryExpiresAt: NOW + 30 * 24 * 60 * 60_000,
  };
  let operationId = '';
  const refreshedDescriptor = () => ({
    v: 1,
    type: 'mobile-relay-credential-refresh',
    gatewayId: stack.record.gateway.id,
    deviceId: DEVICE_ID,
    routeId: ROUTE_ID,
    epoch: 2,
    issuedAt: NOW + 5 * 60_000,
    expiresAt: NOW + 20 * 60_000,
    recoveryEpoch: 1,
    recoveryIssuedAt: NOW,
    recoveryExpiresAt: NOW + 30 * 24 * 60 * 60_000,
    operationId,
  });
  stack.protocol.requestHandler = (request) => {
    if (request.method === 'relay.credential.refresh') {
      operationId = request.options?.operationId ?? '';
      return {
        state: 'completed',
        resultRef: {
          kind: 'mobile-relay-credential-refresh',
          id: request.options?.operationId,
        },
      };
    }
    if (request.method === 'relay.credential.get') {
      return {
        descriptor: refreshedDescriptor(),
        signature: 's'.repeat(86),
      };
    }
    throw new Error(`unexpected ${request.method}`);
  };

  const state = await stack.controller.connect();
  assert.equal(state.phase, 'ready');
  assert.equal(stack.security.credentialRefreshCalls, 0);
  assert.equal(stack.scheduler.runNext(), true);
  await settle();
  assert.equal(stack.security.credentialRefreshCalls, 1);
  assert.equal(stack.security.relayCredentialStatus.epoch, 2);
  assert.deepEqual(
    stack.protocol.requests.map((request) => request.method),
    ['relay.credential.refresh', 'relay.credential.get'],
  );
  assert.equal(
    operationId,
    stack.protocol.requests[0]?.options?.operationId,
  );
  assert.match(operationId, /^[0-9a-f-]{36}$/);
  assert.equal(stack.security.appliedCredentialRefreshes[0]?.routeId, ROUTE_ID);
  assert.equal(stack.security.appliedCredentialRefreshes[0]?.deviceId, DEVICE_ID);
  await stack.controller.dispose();
});

test('controller uses recovery credential to reconnect then immediately refreshes short lease', async () => {
  const stack = await readyStack();
  stack.security.relayCredentialStatus = {
    state: 'recovery',
    epoch: 1,
    expiresAt: NOW - 1_000,
    recoveryEpoch: 1,
    recoveryExpiresAt: NOW + 60_000,
  };
  stack.protocol.requestHandler = (request) => {
    if (request.method === 'relay.credential.refresh') {
      return {
        state: 'completed',
        resultRef: {
          kind: 'mobile-relay-credential-refresh',
          id: request.options?.operationId,
        },
      };
    }
    if (request.method === 'relay.credential.get') {
      return {
        descriptor: {
          v: 1,
          type: 'mobile-relay-credential-refresh',
          gatewayId: stack.record.gateway.id,
          operationId: request.method === 'relay.credential.get'
            ? stack.protocol.requests[0]?.options?.operationId
            : '',
          routeId: ROUTE_ID,
          deviceId: DEVICE_ID,
          epoch: 2,
          expiresAt: NOW + 15 * 60_000,
          recoveryEpoch: 1,
          recoveryExpiresAt: NOW + 60_000,
        },
        signature: 's'.repeat(86),
      };
    }
    throw new Error(`unexpected ${request.method}`);
  };
  const state = await stack.controller.connect();
  assert.equal(state.phase, 'ready');
  assert.equal(stack.security.credentialRefreshCalls, 1);
  assert.equal(stack.security.relayCredentialStatus.state, 'valid');
  await stack.controller.dispose();
});

test('transport loss after ready reconnects through a fresh handshake and preserves no write queue', async () => {
  const stack = await readyStack();
  await stack.controller.connect();
  stack.relay.channels[0]?.serverClose({ code: 4005, reason: 'counterpart_offline' });
  await settle();
  assert.equal(stack.controller.getState().phase, 'reconnecting');
  assert.equal(stack.controller.getState().nextReconnectAt, NOW + 700);
  assert.equal(stack.relay.dialCalls, 1);
  assert.equal(stack.scheduler.runNext(), true);
  await settle();
  assert.equal(stack.controller.getState().phase, 'ready');
  assert.equal(stack.relay.dialCalls, 2);
  assert.equal(stack.e2ee.starts, 2);
  assert.equal(stack.protocol.creates, 2);
  assert.equal(stack.controller.getState().nextReconnectAt, undefined);
  await stack.controller.dispose();
});

test('bounded reconnect stops offline after the configured attempts', async () => {
  const stack = await readyStack();
  stack.relay.failuresRemaining = 20;
  stack.relay.failure = new RelayTransportError('counterpart_offline');
  let state = await stack.controller.connect();
  assert.equal(state.phase, 'reconnecting');
  assert.equal(state.reconnectAttempt, 1);
  for (const expectedAttempt of [2, 3]) {
    assert.equal(stack.scheduler.runNext(), true);
    await settle();
    state = stack.controller.getState();
    if (expectedAttempt === 2) {
      assert.equal(state.phase, 'reconnecting');
      assert.equal(state.reconnectAttempt, 2);
    }
  }
  assert.equal(state.phase, 'offline');
  assert.equal(state.failure?.code, 'relay_counterpart_offline');
  assert.equal(state.failure?.retryable, false);
  assert.equal(stack.relay.dialCalls, 3);
  assert.equal(stack.scheduler.runNext(), false);
  await stack.controller.dispose();
});

test('manual disconnect cancels a pending reconnect and suspension never auto-connects', async () => {
  const stack = await readyStack();
  await stack.controller.connect();
  await stack.controller.disconnect();
  assert.equal(stack.controller.getState().phase, 'offline');
  assert.equal(stack.controller.getState().authenticated, false);
  await stack.controller.connect();
  await stack.controller.suspend();
  assert.equal(stack.controller.getState().phase, 'suspended');
  assert.equal(stack.scheduler.pending.some((entry) => !entry.cancelled), false);
  await stack.controller.dispose();
});

test('revocation is terminal in the pure state machine', () => {
  const bootstrap = validBootstrap();
  let state = reduceConnectionState(initialConnectionState, {
    type: 'gateway_selected',
    gateway: bootstrap.gateway,
    grants: [],
    route: { kind: 'relay', origin: 'wss://relay.example.com', routeId: 'route_0123456789abcd' },
    at: NOW,
  });
  state = reduceConnectionState(state, { type: 'revoked', at: NOW + 1 });
  assert.equal(state.phase, 'revoked');
  assert.equal(state.deviceStatus, 'revoked');
  const afterRetry = reduceConnectionState(state, {
    type: 'connect_started',
    route: { kind: 'relay', origin: 'wss://relay.example.com', routeId: 'route_0123456789abcd' },
    attempt: 1,
    at: NOW + 2,
  });
  assert.equal(afterRetry, state);
});
