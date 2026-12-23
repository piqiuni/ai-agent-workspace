import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NativeSecurityError,
  type RelayCredentialStatus,
} from '../src/security/contracts';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  initialConnectionState,
  reduceConnectionState,
} from '../src/features/connect/connectionState';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';
import { RelayTransportError } from '../src/transport/relay/relayTransport';
import type {
  GatewayRouteChannel,
  SshRouteDialer,
  SshRouteDialInput,
} from '../src/features/connect/routeDialer';
import type { AutomaticConnectionBlock } from '../src/features/connect/types';
import { mobileRouteKey } from '../src/transport/routes/routeSelection';
import {
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayDialer,
  FakeRelayChannel,
  FakeScheduler,
  DEVICE_ID,
  NOW,
  READY_PROTOCOL,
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
  assert.equal(state.connectionId, '55555555-5555-4555-8555-555555555555');
  assert.equal(state.connectionEpoch, 'connection-epoch-1');
  assert.equal(state.capabilitySetDigest, 'd'.repeat(64));
  assert.equal(state.userScope, `usr:v1:${'e'.repeat(64)}`);
  assert.equal(state.capabilities[0]?.id, 'core.sessions');
  assert.deepEqual(state.capabilities[0]?.methods, [
    { name: 'sessions.list', revision: 1, safety: 'read' },
    { name: 'sessions.follow', revision: 1, safety: 'stream' },
    { name: 'sessions.send', revision: 1, safety: 'operation' },
  ]);
  assert.equal(
    state.grants.find((grant) => grant.capability === 'models.read')?.constraints?.readOnly,
    true,
  );
  assert.ok(state.grants.some((grant) => grant.capability === 'models.chat'));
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

test('controller selects an SSH route through the #409 fixed-port dialer hook', async () => {
  const stack = await readyStack();
  await stack.controller.dispose();
  const sshDescriptor = Object.freeze({
    kind: 'ssh' as const,
    host: 'studio.example.com',
    port: 22,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
    mobileProtocolPort: 19_443,
  });
  const record = Object.freeze({
    ...stack.record,
    routes: Object.freeze([sshDescriptor]),
  });
  const sshChannels: FakeRelayChannel[] = [];
  const inputs: SshRouteDialInput[] = [];
  const ssh: SshRouteDialer = {
    async dial(input) {
      inputs.push(input);
      const channel = new FakeRelayChannel();
      sshChannels.push(channel);
      return channel as GatewayRouteChannel;
    },
  };
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  const scheduler = new FakeScheduler(stack.clock);
  const controller = controllerFor(
    record,
    stack.security,
    relay,
    e2ee,
    protocol,
    scheduler,
    stack.clock,
    stack.store,
    undefined,
    ssh,
  );
  assert.equal(controller.getState().route?.kind, 'ssh');
  const connected = await controller.connect();
  assert.equal(connected.phase, 'ready');
  assert.equal(connected.route?.kind, 'ssh');
  assert.equal(relay.dialCalls, 0);
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.gatewayId, stack.record.gateway.id);
  assert.equal(inputs[0]?.deviceId, stack.record.deviceId);
  assert.equal(inputs[0]?.grantRevision, stack.record.grantRevision);
  assert.equal(inputs[0]?.route.mobileProtocolPort, 19_443);
  assert.deepEqual(e2ee.bindings[0]?.route, {
    kind: 'ssh',
    host: sshDescriptor.host,
    port: sshDescriptor.port,
    username: sshDescriptor.username,
    hostKeyFingerprint: sshDescriptor.hostKeyFingerprint,
    mobileProtocolPort: 19_443,
  });
  assert.equal(stack.security.relayCredentialStatusCalls, 0);
  sshChannels[0]?.serverClose({ code: 4012, reason: 'access_revoked' });
  await settle();
  assert.equal(controller.getState().phase, 'revoked');
  assert.equal(controller.getState().failure?.code, 'authorization_revoked');
  await controller.dispose();
});

test('explicit connectRoute performs a fresh handshake from the selected authorized descriptor', async () => {
  const stack = await readyStack();
  await stack.controller.dispose();
  const sshDescriptor = Object.freeze({
    kind: 'ssh' as const,
    host: 'studio.example.com',
    port: 22,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
    mobileProtocolPort: 19_443,
  });
  const record = Object.freeze({
    ...stack.record,
    routes: Object.freeze([...stack.record.routes, sshDescriptor]),
  });
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  const inputs: SshRouteDialInput[] = [];
  const ssh: SshRouteDialer = {
    async dial(input) {
      inputs.push(input);
      return new FakeRelayChannel() as GatewayRouteChannel;
    },
  };
  const controller = controllerFor(
    record,
    stack.security,
    relay,
    e2ee,
    protocol,
    new FakeScheduler(stack.clock),
    stack.clock,
    stack.store,
    undefined,
    ssh,
  );

  const verifiedBefore = stack.security.verifyCalls;
  assert.equal((await controller.connect()).route?.kind, 'relay');
  const fresh = await controller.connectRoute(mobileRouteKey(sshDescriptor));
  assert.equal(fresh.phase, 'ready');
  assert.equal(fresh.route?.kind, 'ssh');
  assert.equal(relay.dialCalls, 1);
  assert.equal(relay.channels[0]?.closeCalls[0]?.reason, 'client_disconnect');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]?.gatewayId, record.gateway.id);
  assert.equal(inputs[0]?.deviceId, record.deviceId);
  assert.equal(inputs[0]?.grantRevision, record.grantRevision);
  assert.equal(stack.security.verifyCalls, verifiedBefore + 2);
  assert.equal(stack.security.identityCalls, verifiedBefore + 2);
  assert.equal(e2ee.starts, 2);
  assert.equal(protocol.creates, 2);

  const beforeUnknown = controller.getState();
  const unknown = await controller.connectRoute('ssh:not-an-authorized-route');
  assert.equal(unknown, beforeUnknown);
  assert.equal(inputs.length, 1);

  const back = await controller.connectRoute(mobileRouteKey(record.routes[0]!));
  assert.equal(back.phase, 'ready');
  assert.equal(back.route?.kind, 'relay');
  assert.equal(relay.dialCalls, 2);
  assert.equal(stack.security.verifyCalls, verifiedBefore + 3);
  await controller.dispose();
});

test('automatic connect and reconnect stay blocked on unknown writes while explicit route recovery remains available', async () => {
  const stack = await readyStack();
  await stack.controller.dispose();
  let block: AutomaticConnectionBlock | null = null;
  const relay = new FakeRelayDialer();
  const scheduler = new FakeScheduler(stack.clock);
  const controller = controllerFor(
    stack.record,
    stack.security,
    relay,
    new FakeE2eeFactory(),
    new FakeProtocolFactory(),
    scheduler,
    stack.clock,
    stack.store,
    undefined,
    undefined,
    () => block,
  );

  assert.equal((await controller.connect()).phase, 'ready');
  block = 'write_outcome_unknown';
  relay.channels[0]?.serverClose({ code: 1006, reason: 'transport_offline' });
  await settle();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().failure?.code, 'write_outcome_unknown');
  assert.equal(relay.dialCalls, 1);
  assert.equal(scheduler.pending.filter((entry) => !entry.cancelled).length, 0);

  const automatic = await controller.connect();
  assert.equal(automatic.failure?.code, 'write_outcome_unknown');
  assert.equal(relay.dialCalls, 1);

  const explicit = await controller.connectRoute(mobileRouteKey(stack.record.routes[0]!));
  assert.equal(explicit.phase, 'ready');
  assert.equal(relay.dialCalls, 2);
  await controller.dispose();
});

test('SSH peer_closed reconnects without native revocation while authorization_revoked revokes the route', async () => {
  const descriptor = Object.freeze({
    kind: 'ssh' as const,
    host: 'studio.example.com',
    port: 22,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
    mobileProtocolPort: 19_443,
  });
  const run = async (close: { code: number; reason: string }) => {
    const stack = await readyStack();
    await stack.controller.dispose();
    const record = Object.freeze({ ...stack.record, routes: Object.freeze([descriptor]) });
    let invalidations = 0;
    const channel = new FakeRelayChannel();
    Object.assign(channel, {
      async invalidateAuthorization() {
        invalidations += 1;
        channel.serverClose({ code: 4012, reason: 'authorization_revoked' });
      },
    });
    const ssh: SshRouteDialer = {
      async dial() {
        return channel as GatewayRouteChannel;
      },
    };
    const controller = controllerFor(
      record,
      stack.security,
      new FakeRelayDialer(),
      new FakeE2eeFactory(),
      new FakeProtocolFactory(),
      new FakeScheduler(stack.clock),
      stack.clock,
      stack.store,
      undefined,
      ssh,
    );
    assert.equal((await controller.connect()).phase, 'ready');
    channel.serverClose(close);
    await settle();
    return { controller, invalidations, state: controller.getState() };
  };

  const peer = await run({ code: 1006, reason: 'peer_closed' });
  assert.equal(peer.invalidations, 0);
  assert.equal(peer.state.phase, 'reconnecting');
  await peer.controller.dispose();

  const revoked = await run({ code: 4012, reason: 'authorization_revoked' });
  assert.equal(revoked.invalidations, 1);
  assert.equal(revoked.state.phase, 'revoked');
  assert.equal(revoked.state.failure?.code, 'authorization_revoked');
  await revoked.controller.dispose();
});

test('SSH hook authorization errors map to terminal revoked/auth-rejected states', async () => {
  for (const [code, phase, failure] of [
    ['ssh_authorization_revoked', 'revoked', 'authorization_revoked'],
    ['ssh_authorization_rejected', 'auth-rejected', 'protocol_auth_rejected'],
  ] as const) {
    const stack = await readyStack();
    await stack.controller.dispose();
    const record = Object.freeze({
      ...stack.record,
      routes: Object.freeze([{
        kind: 'ssh' as const,
        host: 'studio.example.com',
        port: 22,
        username: 'sovrel-mobile-test',
        hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
        mobileProtocolPort: 19_443,
      }]),
    });
    const ssh: SshRouteDialer = {
      async dial() {
        throw Object.assign(new Error(code), { code });
      },
    };
    const controller = controllerFor(
      record,
      stack.security,
      new FakeRelayDialer(),
      new FakeE2eeFactory(),
      new FakeProtocolFactory(),
      new FakeScheduler(stack.clock),
      stack.clock,
      stack.store,
      undefined,
      ssh,
    );
    const state = await controller.connect();
    assert.equal(state.phase, phase);
    assert.equal(state.failure?.code, failure);
    assert.equal(state.failure?.retryable, false);
    await controller.dispose();
  }
});

test('relay route remains preferred when an SSH dialer hook and both routes exist', async () => {
  const stack = await readyStack();
  await stack.controller.dispose();
  const sshDescriptor = Object.freeze({
    kind: 'ssh' as const,
    host: 'studio.example.com',
    port: 22,
    username: 'sovrel-mobile-test',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
    mobileProtocolPort: 19_443,
  });
  const record = Object.freeze({
    ...stack.record,
    routes: Object.freeze([sshDescriptor, ...stack.record.routes]),
  });
  let sshCalls = 0;
  const ssh: SshRouteDialer = {
    async dial() {
      sshCalls += 1;
      throw new Error('SSH should not be selected while Relay is available');
    },
  };
  const relay = new FakeRelayDialer();
  const controller = controllerFor(
    record,
    stack.security,
    relay,
    new FakeE2eeFactory(),
    new FakeProtocolFactory(),
    new FakeScheduler(stack.clock),
    stack.clock,
    stack.store,
    undefined,
    ssh,
  );
  assert.equal(controller.getState().route?.kind, 'relay');
  const state = await controller.connect();
  assert.equal(state.phase, 'ready');
  assert.equal(relay.dialCalls, 1);
  assert.equal(sshCalls, 0);
  await controller.dispose();
});

test('SSH-only record fails closed when no configured SSH dialer is available', async () => {
  const stack = await readyStack();
  await stack.controller.dispose();
  const record = Object.freeze({
    ...stack.record,
    routes: Object.freeze([{
      kind: 'ssh' as const,
      host: 'studio.example.com',
      port: 22,
      username: 'sovrel-mobile-test',
      hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
      mobileProtocolPort: 19_443,
    }]),
  });
  const relay = new FakeRelayDialer();
  const controller = controllerFor(
    record,
    stack.security,
    relay,
    new FakeE2eeFactory(),
    new FakeProtocolFactory(),
    new FakeScheduler(stack.clock),
    stack.clock,
    stack.store,
  );
  assert.equal(controller.getState().route, undefined);
  const state = await controller.connect();
  assert.equal(state.phase, 'offline');
  assert.equal(state.failure?.code, 'route_unavailable');
  assert.equal(state.failure?.retryable, false);
  assert.equal(relay.dialCalls, 0);
  await controller.dispose();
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

test('Relay 4012 access_revoked and device_revoked close reasons terminate as revoked', async () => {
  for (const close of [
    { code: 4012, reason: 'access_revoked' },
    { code: 1000, reason: 'device_revoked' },
  ]) {
    const stack = await readyStack();
    await stack.controller.connect();
    stack.relay.channels[0]?.serverClose(close);
    await settle();
    const state = stack.controller.getState();
    assert.equal(state.phase, 'revoked');
    assert.equal(state.deviceStatus, 'revoked');
    assert.equal(state.authenticated, false);
    assert.equal(state.failure?.code, 'authorization_revoked');
    assert.equal(state.failure?.retryable, false);
    assert.equal(stack.relay.dialCalls, 1);
    assert.equal(stack.scheduler.pending.some((entry) => !entry.cancelled), false);
    await stack.controller.dispose();
  }
});

test('controller exposes ready request/stream operations and revokes on authorization_revoked', async () => {
  const stack = await readyStack();
  await stack.controller.connect();
  let receivedOperationId = '';
  stack.protocol.requestHandler = (request) => {
    if (request.method === 'sessions.list') {
      return { sessions: [{ id: 'session-1' }] };
    }
    if (request.method === 'relay.credential.refresh') {
      receivedOperationId = request.options?.operationId ?? '';
      return { state: 'completed', resultRef: { kind: 'mobile-relay-credential-refresh', id: receivedOperationId } };
    }
    throw new Error(`unexpected ${request.method}`);
  };
  const result = await stack.controller.request('sessions.list', { limit: 1 });
  assert.deepEqual(result, { sessions: [{ id: 'session-1' }] });
  await assert.rejects(
    stack.controller.request('sessions.follow', { topic: 'session.transcript' }),
    /unsupported-method/u,
  );

  const cursor = { streamId: 'session.transcript:s-1', epoch: 'epoch-1', seq: 1 };
  let invocation = 0;
  stack.protocol.streamHandler = async () => {
    invocation += 1;
    return Object.freeze({
      subscriptionId: '22222222-2222-4222-8222-222222222222',
      topic: 'session.transcript',
      mode: 'snapshot_first' as const,
      get closed() {
        return false;
      },
      async ack() {},
      async close() {},
    });
  };
  const stream = await stack.controller.openStream({
    method: 'sessions.follow',
    params: { topic: 'session.transcript' },
    onEvent: () => {},
  });
  assert.equal(stream.subscriptionId, '22222222-2222-4222-8222-222222222222');
  assert.equal(invocation, 1);

  stack.protocol.requestHandler = () => {
    throw new ProtocolAdapterError('authorization_revoked', {
      protocolCode: 'authorization_revoked',
      safeToRetrySameOperation: false,
    });
  };
  await assert.rejects(
    stack.controller.request('sessions.list', {}),
    (error: unknown) =>
      error instanceof ProtocolAdapterError &&
      error.code === 'authorization_revoked',
  );
  await settle();
  assert.equal(stack.controller.getState().phase, 'revoked');
  assert.equal(stack.controller.getState().deviceStatus, 'revoked');
  await stack.controller.dispose();
  assert.equal(cursor.seq, 1);
});

test('fatal protocol closes leave ready and recover only through a new authenticated handle', async () => {
  for (const failure of [
    new ProtocolAdapterError('protocol_failed', { protocolCode: 'stream_callback_failed' }),
    new ProtocolAdapterError('protocol_incompatible', { protocolCode: 'stream_cursor_mismatch' }),
    new ProtocolAdapterError('protocol_connection_lost'),
  ]) {
    const stack = await readyStack();
    await stack.controller.connect();
    const firstCreates = stack.protocol.creates;
    stack.protocol.fail(failure);
    await settle();
    const failed = stack.controller.getState();
    assert.notEqual(failed.phase, 'ready');
    assert.equal(failed.authenticated, false);
    assert.equal(failed.connectionId, undefined);
    assert.equal(failed.failure?.code, 'transport_offline');
    assert.equal(failed.failure?.retryable, true);
    assert.equal(stack.scheduler.runNext(), true);
    await settle();
    const recovered = stack.controller.getState();
    assert.equal(recovered.phase, 'ready');
    assert.equal(recovered.authenticated, true);
    assert.equal(stack.protocol.creates, firstCreates + 1);
    await stack.controller.dispose();
  }
});

test('fatal protocol failure during delayed credential status fences the attempt before ready', async () => {
  const stack = await readyStack();
  let resolveStatus!: (status: RelayCredentialStatus) => void;
  let markStatusRequested!: () => void;
  const statusRequested = new Promise<void>((resolve) => {
    markStatusRequested = resolve;
  });
  const originalStatus = stack.security.getRelayCredentialStatus.bind(stack.security);
  stack.security.getRelayCredentialStatus = () =>
    new Promise<RelayCredentialStatus>((resolve) => {
      resolveStatus = resolve;
      markStatusRequested();
    });

  const connecting = stack.controller.connect();
  await statusRequested;
  assert.equal(stack.controller.getState().phase, 'authenticating');
  stack.protocol.fail(new ProtocolAdapterError('protocol_failed', {
    protocolCode: 'delayed_status_failure',
  }));
  const failed = await connecting;
  assert.equal(failed.phase, 'reconnecting');
  assert.equal(failed.authenticated, false);
  assert.equal(failed.connectionId, undefined);
  assert.equal(failed.failure?.code, 'transport_offline');

  resolveStatus({
    state: 'missing',
    epoch: 0,
    expiresAt: 0,
    recoveryEpoch: 0,
    recoveryExpiresAt: 0,
  });
  await settle();
  assert.equal(stack.controller.getState().phase, 'reconnecting');
  assert.equal(stack.controller.getState().authenticated, false);
  stack.security.getRelayCredentialStatus = originalStatus;
  assert.equal(stack.scheduler.runNext(), true);
  await settle();
  assert.equal(stack.controller.getState().phase, 'ready');
  assert.equal(stack.protocol.creates, 2);
  await stack.controller.dispose();
});

test('controller exposes binary upload frames only when the negotiated attachment method is supported', async () => {
  const stack = await readyStack();
  stack.protocol.handshakeHandler = async () => ({
    ...READY_PROTOCOL,
    capabilities: Object.freeze([
      ...READY_PROTOCOL.capabilities,
      Object.freeze({
        id: 'core.attachments',
        revision: 1,
        support: 'supported' as const,
        methods: Object.freeze([
          Object.freeze({
            name: 'attachments.upload.begin',
            revision: 1,
            safety: 'operation' as const,
          }),
        ]),
      }),
    ]),
  });
  await stack.controller.connect();
  await stack.controller.sendBinary(Uint8Array.of(1, 2, 3));
  assert.deepEqual(stack.protocol.binaryPayloads, [Uint8Array.of(1, 2, 3)]);
  await stack.controller.dispose();

  const unsupported = await readyStack();
  await unsupported.controller.connect();
  await assert.rejects(
    unsupported.controller.sendBinary(Uint8Array.of(1, 2, 3)),
    /unsupported/i,
  );
  await unsupported.controller.dispose();
});

test('fatal protocol failure during handshake fences a late success before ready', async () => {
  const stack = await readyStack();
  let releaseHandshake!: (value: typeof READY_PROTOCOL) => void;
  let markHandshakeStarted!: () => void;
  const handshakeStarted = new Promise<void>((resolve) => {
    markHandshakeStarted = resolve;
  });
  stack.protocol.handshakeHandler = () => {
    markHandshakeStarted();
    return new Promise<typeof READY_PROTOCOL>((resolve) => {
      releaseHandshake = resolve;
    });
  };

  const connecting = stack.controller.connect();
  await handshakeStarted;
  assert.equal(stack.controller.getState().phase, 'authenticating');
  stack.protocol.fail(new ProtocolAdapterError('protocol_failed', {
    protocolCode: 'same_payload_after_capabilities',
  }));
  releaseHandshake(READY_PROTOCOL);
  const failed = await connecting;
  assert.equal(failed.phase, 'reconnecting');
  assert.equal(failed.authenticated, false);
  assert.equal(failed.failure?.code, 'transport_offline');

  stack.protocol.handshakeHandler = null;
  assert.equal(stack.scheduler.runNext(), true);
  await settle();
  assert.equal(stack.controller.getState().phase, 'ready');
  assert.equal(stack.protocol.creates, 2);
  await stack.controller.dispose();
});

test('SSH channel close failure preserves degraded state and retries before dialing again', async () => {
  const stack = await readyStack();
  await stack.controller.connect();
  const channel = stack.relay.channels[0]!;
  channel.closeFailure = new Error('native sshClose failed');

  await stack.controller.disconnect();
  let state = stack.controller.getState();
  assert.equal(state.phase, 'offline');
  assert.equal(state.failure?.code, 'ssh_tunnel_close_failed');
  assert.equal(state.authenticated, false);
  assert.equal(stack.relay.dialCalls, 1);

  state = await stack.controller.connect();
  assert.equal(state.failure?.code, 'ssh_tunnel_close_failed');
  assert.equal(stack.relay.dialCalls, 1);

  channel.closeFailure = null;
  state = await stack.controller.connect();
  assert.equal(state.phase, 'ready');
  assert.equal(state.failure, undefined);
  assert.equal(stack.relay.dialCalls, 2);
  await stack.controller.dispose();
});

test('bounded SSH channel close timeout fails closed and recovers on a later connect', async () => {
  const stack = await readyStack();
  await stack.controller.connect();
  const channel = stack.relay.channels[0]!;
  channel.hangingClose = true;

  const disconnecting = stack.controller.disconnect();
  await settle();
  assert.equal(stack.scheduler.runNext(), true);
  await disconnecting;
  assert.equal(stack.controller.getState().phase, 'offline');
  assert.equal(stack.controller.getState().failure?.code, 'ssh_tunnel_close_failed');
  assert.equal(stack.relay.dialCalls, 1);

  channel.hangingClose = false;
  const recovered = await stack.controller.connect();
  assert.equal(recovered.phase, 'ready');
  assert.equal(stack.relay.dialCalls, 2);
  await stack.controller.dispose();
});
