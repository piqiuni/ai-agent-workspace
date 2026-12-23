import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileRouteDescriptor } from '../src/security/contracts';
import { GatewayRouteManager } from '../src/transport/routes/routeManager';
import {
  mobileRouteKey,
  orderRouteCandidates,
} from '../src/transport/routes/routeSelection';
import type {
  RouteConnector,
  RouteConnectInput,
  RouteResyncRequest,
  RouteResyncSnapshot,
  RouteSession,
} from '../src/transport/routes/types';

const NOW = 1_800_000_000_000;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const SSH_ROUTE: MobileRouteDescriptor = {
  kind: 'ssh',
  host: 'windows.example.com',
  port: 2222,
  username: 'sovrel-mobile-test',
  mobileProtocolPort: 19443,
  hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
};

const RELAY_ROUTE: MobileRouteDescriptor = {
  kind: 'relay',
  origin: 'wss://relay.example.com',
  routeId: 'route_0123456789abcd',
};

class FakeSession implements RouteSession {
  readonly authenticated = true as const;
  readonly protocolVersion = 1 as const;
  capabilityDigest = 'd'.repeat(64);
  snapshotCapabilityDigest: string | null = null;
  snapshotCursor: string | null = null;
  resyncFailure: Error | null = null;
  resyncGate: Promise<void> | null = null;
  resyncHonorsAbort = true;
  readonly resyncCalls: RouteResyncRequest[] = [];
  closeCalls = 0;
  closeFailure: Error | null = null;
  closeGate: Promise<void> | null = null;
  throwOnClose = false;

  constructor(
    readonly routeKey: string,
    readonly generation: number,
    private readonly events: string[],
  ) {}

  async resync(request: RouteResyncRequest): Promise<RouteResyncSnapshot> {
    this.resyncCalls.push(request);
    const gate = this.resyncGate;
    this.resyncGate = null;
    if (gate && this.resyncHonorsAbort) {
      await new Promise<void>((resolve, reject) => {
        const abort = () =>
          reject(Object.assign(new Error('resync aborted'), { code: 'route_resync_cancelled' }));
        if (request.signal.aborted) {
          abort();
          return;
        }
        request.signal.addEventListener('abort', abort, { once: true });
        void gate.then(() => {
          request.signal.removeEventListener('abort', abort);
          resolve();
        });
      });
    } else if (gate) {
      await gate;
    }
    if (this.resyncFailure) throw this.resyncFailure;
    return {
      authenticated: true,
      cursor:
        this.snapshotCursor ??
        `${this.routeKey}|g${request.generation}|${request.reason}`,
      capabilityDigest: this.snapshotCapabilityDigest ?? this.capabilityDigest,
    };
  }

  close(): Promise<void> {
    this.events.push(`close:${this.routeKey}:${this.generation}`);
    this.closeCalls += 1;
    if (this.throwOnClose) throw new Error('synchronous close failure');
    return this.finishClose();
  }

  private async finishClose(): Promise<void> {
    const gate = this.closeGate;
    this.closeGate = null;
    if (gate) await gate;
    if (this.closeFailure) throw this.closeFailure;
  }
}

class FakeConnector implements RouteConnector {
  readonly dials: RouteConnectInput[] = [];
  readonly sessions: FakeSession[] = [];
  readonly events: string[] = [];
  readonly failures = new Map<MobileRouteDescriptor['kind'], string[]>();
  closeFailureForNextSession = false;
  invalidSession = false;
  connectGate: Promise<void> | null = null;
  configureNextSession: ((session: FakeSession) => void) | null = null;

  async connect(input: RouteConnectInput): Promise<RouteSession> {
    this.dials.push(input);
    this.events.push(`connect:${input.routeKey}:${input.generation}`);
    const gate = this.connectGate;
    this.connectGate = null;
    if (gate) await gate;
    const failure = this.failures.get(input.route.kind)?.shift();
    if (failure) {
      throw Object.assign(new Error('connect failed'), { code: failure });
    }
    if (this.invalidSession) {
      return {
        authenticated: false,
        protocolVersion: 1,
        capabilityDigest: 'd'.repeat(64),
        resync: async () => ({
          authenticated: true,
          cursor: 'invalid',
          capabilityDigest: 'd'.repeat(64),
        }),
        close: async () => undefined,
      } as unknown as RouteSession;
    }
    const session = new FakeSession(input.routeKey, input.generation, this.events);
    if (this.closeFailureForNextSession) {
      session.closeFailure = new Error('close failed');
      this.closeFailureForNextSession = false;
    }
    this.configureNextSession?.(session);
    this.configureNextSession = null;
    this.sessions.push(session);
    return session;
  }
}

function managerFor(
  connector: FakeConnector,
  options: {
    readonly routes?: readonly MobileRouteDescriptor[];
    readonly allowAutomaticFallback?: boolean;
    readonly cooldownMs?: number;
    readonly disposeTimeoutMs?: number;
  } = {},
) {
  let now = NOW;
  const manager = new GatewayRouteManager({
    routes: options.routes ?? [RELAY_ROUTE, SSH_ROUTE],
    policy: {
      preferredKinds: ['ssh', 'relay'],
      allowAutomaticFallback: options.allowAutomaticFallback ?? true,
      failureCooldownMs: options.cooldownMs ?? 10_000,
    },
    connector,
    now: () => now,
    ...(options.disposeTimeoutMs === undefined
      ? {}
      : { disposeTimeoutMs: options.disposeTimeoutMs }),
  });
  return {
    manager,
    now: () => now,
    advanceNow: (ms: number) => {
      now += ms;
    },
  };
}

test('route selection prefers the configured kind order and keeps manual and cooling routes visible', () => {
  const sshKey = mobileRouteKey(SSH_ROUTE);
  const relayKey = mobileRouteKey(RELAY_ROUTE);
  const routes = [
    { routeKey: relayKey, route: RELAY_ROUTE },
    { routeKey: sshKey, route: SSH_ROUTE },
  ];
  const health = [
    {
      routeKey: sshKey,
      kind: 'ssh' as const,
      status: 'healthy' as const,
      consecutiveFailures: 0,
      lastFailureCode: null,
      lastCheckedAt: NOW,
      retryAt: null,
    },
    {
      routeKey: relayKey,
      kind: 'relay' as const,
      status: 'unhealthy' as const,
      consecutiveFailures: 2,
      lastFailureCode: 'transport_offline',
      lastCheckedAt: NOW,
      retryAt: NOW + 1_000,
    },
  ];
  const normal = orderRouteCandidates({
    routes,
    health,
    policy: {
      preferredKinds: ['ssh', 'relay'],
      allowAutomaticFallback: true,
      failureCooldownMs: 10_000,
    },
    manualRouteKey: null,
    now: NOW,
  });
  assert.deepEqual(normal.map((entry) => entry.routeKey), [sshKey, relayKey]);

  const manual = orderRouteCandidates({
    routes,
    health,
    policy: {
      preferredKinds: ['ssh', 'relay'],
      allowAutomaticFallback: true,
      failureCooldownMs: 10_000,
    },
    manualRouteKey: relayKey,
    now: NOW,
  });
  assert.deepEqual(manual.map((entry) => entry.routeKey), [relayKey, sshKey]);
});

test('connect uses SSH first, authenticates again and establishes an initial cursor snapshot', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  const result = await manager.connect();
  assert.equal(result.ok, true);
  assert.equal(result.routeKey, mobileRouteKey(SSH_ROUTE));
  assert.equal(connector.dials.length, 1);
  assert.equal(connector.dials[0]?.freshAuthentication, true);
  assert.equal(connector.dials[0]?.generation, 1);
  assert.equal(connector.sessions[0]?.resyncCalls[0]?.reason, 'initial');
  assert.equal(connector.sessions[0]?.resyncCalls[0]?.cursor, null);
  const state = manager.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.authenticated, true);
  assert.equal(state.activeGeneration, 1);
  assert.equal(state.capabilityDigest, 'd'.repeat(64));
  assert.equal(state.capabilitiesReady, true);
  assert.equal(state.capabilityRevision, 1);
  assert.equal(state.cursor, `${mobileRouteKey(SSH_ROUTE)}|g1|initial`);
  assert.equal(state.health.find((entry) => entry.routeKey === mobileRouteKey(SSH_ROUTE))?.status, 'healthy');
  await manager.dispose();
});

test('a concurrent initial connect is rejected while the first dial is still pending', async () => {
  const connector = new FakeConnector();
  const gate = deferred();
  connector.connectGate = gate.promise;
  const { manager } = managerFor(connector);

  const first = manager.connect();
  while (connector.dials.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  const second = await manager.connect();
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'transition_in_progress');
  assert.equal(connector.dials.length, 1);
  assert.equal(manager.getState().phase, 'connecting');

  gate.resolve();
  assert.equal((await first).ok, true);
  assert.equal(connector.dials.length, 1);
  await manager.dispose();
});

test('failed preferred route falls back to Relay after a fresh authentication and resync', async () => {
  const connector = new FakeConnector();
  connector.failures.set('ssh', ['ssh_native_connect_failed']);
  const { manager } = managerFor(connector);
  const result = await manager.connect();
  assert.equal(result.ok, true);
  assert.equal(result.routeKey, mobileRouteKey(RELAY_ROUTE));
  assert.deepEqual(
    connector.dials.map((entry) => [entry.route.kind, entry.generation, entry.freshAuthentication]),
    [
      ['ssh', 1, true],
      ['relay', 2, true],
    ],
  );
  const state = manager.getState();
  assert.equal(state.phase, 'ready');
  assert.equal(state.activeGeneration, 2);
  assert.equal(state.health.find((entry) => entry.kind === 'ssh')?.status, 'unhealthy');
  assert.equal(state.health.find((entry) => entry.kind === 'ssh')?.lastFailureCode, 'ssh_native_connect_failed');
  assert.ok(state.diagnostics.some((entry) => entry.code === 'ssh_native_connect_failed'));
  assert.ok(state.diagnostics.some((entry) => entry.code === 'route_connected' && entry.routeKey?.startsWith('relay:')));
  await manager.dispose();
});

test('automatic fallback disabled fails closed after the preferred route rejects authentication', async () => {
  const connector = new FakeConnector();
  connector.failures.set('ssh', ['ssh_authorization_rejected']);
  const { manager } = managerFor(connector, { allowAutomaticFallback: false });
  const result = await manager.connect();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'all_routes_failed');
  assert.equal(connector.dials.length, 1);
  const state = manager.getState();
  assert.equal(state.phase, 'blocked');
  assert.equal(state.blockedReason, 'route_switch_failed');
  assert.equal(state.authenticated, false);
});

test('manual route switch closes the old session before one fresh handshake and resync', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const oldKey = mobileRouteKey(SSH_ROUTE);
  const relayKey = mobileRouteKey(RELAY_ROUTE);
  const switched = await manager.switchTo(relayKey, { strict: true });
  assert.equal(switched.ok, true);
  assert.equal(switched.routeKey, relayKey);
  assert.deepEqual(connector.events, [
    `connect:${oldKey}:1`,
    `close:${oldKey}:1`,
    `connect:${relayKey}:2`,
  ]);
  assert.equal(connector.sessions[1]?.resyncCalls[0]?.reason, 'route_switch');
  assert.equal(connector.sessions[1]?.resyncCalls[0]?.generation, 2);
  assert.equal(manager.getState().activeGeneration, 2);
  await manager.dispose();
});

test('overlapping connect, switch and transport transitions are rejected without a second dial', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const activeRoute = manager.getState().activeRouteKey!;
  const activeGeneration = manager.getState().activeGeneration!;
  const gate = deferred();
  connector.connectGate = gate.promise;

  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  while (connector.dials.length < 2) await new Promise<void>((resolve) => setImmediate(resolve));

  const concurrentSwitch = await manager.switchTo(activeRoute, { strict: true });
  assert.equal(concurrentSwitch.ok, false);
  assert.equal(concurrentSwitch.reason, 'transition_in_progress');
  const concurrentConnect = await manager.connect();
  assert.equal(concurrentConnect.ok, false);
  assert.equal(concurrentConnect.reason, 'transition_in_progress');
  const concurrentFailure = await manager.reportTransportFailure({
    routeKey: activeRoute,
    generation: activeGeneration,
  });
  assert.equal(concurrentFailure.reason, 'transition_in_progress');
  assert.equal(connector.dials.length, 2);
  assert.equal(manager.getState().capabilitiesReady, false);
  assert.equal(manager.getState().capabilityDigest, null);

  gate.resolve();
  const switched = await switching;
  assert.equal(switched.ok, true);
  assert.equal(switched.routeKey, mobileRouteKey(RELAY_ROUTE));
  assert.equal(connector.dials.length, 2);
  assert.equal(manager.getState().capabilitiesReady, true);
  await manager.dispose();
});

test('dispose invalidates an in-flight candidate so it cannot commit after shutdown begins', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const gate = deferred();
  connector.connectGate = gate.promise;
  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  while (connector.dials.length < 2) await new Promise<void>((resolve) => setImmediate(resolve));

  const disposing = manager.dispose();
  const concurrentDispose = manager.dispose();
  assert.strictEqual(concurrentDispose, disposing);
  let concurrentSettled = false;
  void concurrentDispose.then(
    () => {
      concurrentSettled = true;
    },
    () => {
      concurrentSettled = true;
    },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(concurrentSettled, false);
  assert.equal(manager.getState().phase, 'disposed');
  assert.equal(manager.getState().capabilitiesReady, false);
  assert.equal(connector.dials[1]?.signal?.aborted, true);
  gate.resolve();

  const switched = await switching;
  assert.equal(switched.ok, false);
  await disposing;
  assert.equal(connector.sessions[1]?.closeCalls, 1);
  assert.equal(connector.sessions[1]?.resyncCalls.length, 0);
  assert.equal(manager.getState().phase, 'disposed');
  assert.equal(manager.getState().activeRouteKey, null);
});

test('dispose aborts a candidate resync and discards its late snapshot', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const gate = deferred();
  connector.configureNextSession = (session) => {
    session.resyncGate = gate.promise;
    session.snapshotCursor = 'late-candidate-cursor';
  };
  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  while (connector.sessions[1]?.resyncCalls.length !== 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const resyncRequest = connector.sessions[1]!.resyncCalls[0]!;

  const disposing = manager.dispose();
  assert.equal(resyncRequest.signal?.aborted, true);
  gate.resolve();
  assert.equal((await switching).ok, false);
  await disposing;
  assert.equal(connector.sessions[1]?.closeCalls, 1);
  assert.equal(manager.getState().phase, 'disposed');
  assert.equal(manager.getState().activeRouteKey, null);
  assert.notEqual(manager.getState().cursor, 'late-candidate-cursor');
});

test('an invalidated candidate with a failed close is retained without becoming the active route', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const gate = deferred();
  connector.connectGate = gate.promise;
  connector.configureNextSession = (session) => {
    session.closeFailure = new Error('candidate close failed');
  };
  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  while (connector.dials.length < 2) await new Promise<void>((resolve) => setImmediate(resolve));

  const disposing = manager.dispose();
  gate.resolve();
  assert.equal((await switching).ok, false);
  await assert.rejects(disposing, /route_close_failed/);
  const state = manager.getState();
  assert.equal(state.phase, 'disposed');
  assert.equal(state.activeRouteKey, null);
  assert.equal(state.capabilitiesReady, false);
  assert.equal(connector.sessions[1]?.closeCalls, 1);
  assert.equal(connector.sessions[1]?.resyncCalls.length, 0);
  assert.equal((await manager.connect()).ok, false);
  assert.equal(connector.dials.length, 2);
});

test('a non-cooperative candidate resync is registered and dispose retry closes the same handle once', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector, { disposeTimeoutMs: 20 });
  await manager.connect();
  const resyncGate = deferred();
  const closeGate = deferred();
  connector.configureNextSession = (session) => {
    session.resyncGate = resyncGate.promise;
    session.resyncHonorsAbort = false;
    session.closeGate = closeGate.promise;
  };
  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  while (connector.sessions[1]?.resyncCalls.length !== 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const candidate = connector.sessions[1]!;

  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(candidate.closeCalls, 1);
  assert.equal(manager.getState().phase, 'disposed');
  assert.equal(manager.getState().activeRouteKey, null);
  assert.equal(manager.getState().capabilitiesReady, false);

  closeGate.resolve();
  assert.equal((await switching).ok, false);
  await manager.dispose();
  assert.equal(candidate.closeCalls, 1);
  assert.equal(candidate.resyncCalls.length, 1);
  assert.equal(connector.dials.length, 2);
  assert.equal(manager.getState().activeRouteKey, null);
  resyncGate.resolve();
});

test('dispose is bounded, aborts the dial signal, and can retry cleanup after timeout', async () => {
  const connector = new FakeConnector();
  const gate = deferred();
  connector.connectGate = gate.promise;
  const { manager } = managerFor(connector, { disposeTimeoutMs: 20 });

  const connecting = manager.connect();
  while (connector.dials.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  await assert.rejects(manager.dispose(), /route_dispose_timeout/);
  assert.equal(connector.dials[0]?.signal?.aborted, true);
  assert.equal(manager.getState().phase, 'disposed');

  gate.resolve();
  assert.equal((await connecting).ok, false);
  await manager.dispose();
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.equal(connector.sessions[0]?.resyncCalls.length, 0);
  assert.equal(manager.getState().phase, 'disposed');
});

test('a hanging close is observed, not invoked twice, until the original promise settles', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector, { disposeTimeoutMs: 20 });
  await manager.connect();
  const originalRoute = manager.getState().activeRouteKey;
  const gate = deferred();
  connector.sessions[0]!.closeGate = gate.promise;

  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(manager.getState().phase, 'disposed');
  assert.equal(manager.getState().activeRouteKey, originalRoute);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.ok(manager.getState().diagnostics.some((entry) => entry.code === 'route_close_timeout'));
  assert.equal((await manager.connect()).ok, false);

  const retrying = manager.dispose();
  let retrySettled = false;
  void retrying.then(
    () => {
      retrySettled = true;
    },
    () => {
      retrySettled = true;
    },
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(retrySettled, false);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  gate.resolve();
  await retrying;
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.equal(manager.getState().activeRouteKey, null);
});

test('a rejecting close promise is cached and never re-invokes or reports a later success', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  connector.sessions[0]!.closeFailure = new Error('close rejected');

  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.equal(manager.getState().phase, 'disposed');
  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.equal((await manager.connect()).ok, false);
});

test('a synchronous close throw is normalized to the same cached failure', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  connector.sessions[0]!.throwOnClose = true;

  await assert.rejects(manager.dispose(), /route_close_failed/);
  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.equal(manager.getState().phase, 'disposed');
});

test('generation fencing rejects stale or duplicate frames and a sequence gap resyncs without redialing', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const firstGeneration = manager.getState().activeGeneration!;
  const firstRoute = manager.getState().activeRouteKey!;
  await manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  const routeKey = manager.getState().activeRouteKey!;
  const generation = manager.getState().activeGeneration!;
  assert.notEqual(generation, firstGeneration);
  assert.deepEqual(manager.acceptFrame({ routeKey: firstRoute, generation: firstGeneration, sequence: 1 }), {
    status: 'rejected',
    reason: 'stale_generation',
  });
  assert.deepEqual(manager.acceptFrame({ routeKey, generation, sequence: 1 }), {
    status: 'accepted',
    sequence: 1,
  });
  assert.deepEqual(manager.acceptFrame({ routeKey, generation, sequence: 1 }), {
    status: 'duplicate',
    sequence: 1,
  });
  assert.deepEqual(manager.acceptFrame({ routeKey, generation, sequence: 3 }), {
    status: 'resync_required',
  });
  assert.equal(manager.getState().resyncRequired, true);
  const dialsBeforeResync = connector.dials.length;
  assert.equal(await manager.resyncActive(), true);
  assert.equal(connector.dials.length, dialsBeforeResync);
  assert.equal(connector.sessions.at(-1)?.resyncCalls.at(-1)?.reason, 'gap');
  assert.equal(manager.getState().resyncRequired, false);
  assert.deepEqual(manager.acceptFrame({ routeKey, generation, sequence: 1 }), {
    status: 'accepted',
    sequence: 1,
  });
  await manager.dispose();
});

test('concurrent active resync calls share one in-flight snapshot request', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const session = connector.sessions[0]!;
  assert.equal(session.resyncCalls.length, 1);
  const gate = deferred();
  session.resyncGate = gate.promise;
  session.snapshotCursor = 'cursor-after-resync';

  const first = manager.resyncActive();
  const second = manager.resyncActive();
  assert.strictEqual(second, first);
  assert.equal(session.resyncCalls.length, 2);
  gate.resolve();
  assert.equal(await first, true);
  assert.equal(await second, true);
  assert.equal(manager.getState().cursor, 'cursor-after-resync');
  assert.equal(connector.dials.length, 1);
  await manager.dispose();
});

test('a stale resync response cannot regress the cursor or clear a new route resync flag', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const staleSession = connector.sessions[0]!;
  const gate = deferred();
  staleSession.resyncGate = gate.promise;
  staleSession.snapshotCursor = 'stale-cursor';
  const staleResync = manager.resyncActive();

  assert.equal(
    (await manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true })).ok,
    true,
  );
  const routeKey = manager.getState().activeRouteKey!;
  const generation = manager.getState().activeGeneration!;
  assert.deepEqual(manager.acceptFrame({ routeKey, generation, sequence: 2 }), {
    status: 'resync_required',
  });
  assert.equal(manager.getState().resyncRequired, true);
  const newRouteCursor = manager.getState().cursor;

  gate.resolve();
  assert.equal(await staleResync, false);
  assert.equal(manager.getState().cursor, newRouteCursor);
  assert.equal(manager.getState().resyncRequired, true);
  assert.equal(manager.getState().activeGeneration, generation);
  await manager.dispose();
});

test('a new sequence gap invalidates a resync snapshot that was already in flight', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const routeKey = manager.getState().activeRouteKey!;
  const generation = manager.getState().activeGeneration!;
  assert.equal(manager.acceptFrame({ routeKey, generation, sequence: 1 }).status, 'accepted');
  const cursorBefore = manager.getState().cursor;
  const session = connector.sessions[0]!;
  const gate = deferred();
  session.resyncGate = gate.promise;
  session.snapshotCursor = 'stale-snapshot-cursor';

  const resync = manager.resyncActive();
  assert.equal(manager.acceptFrame({ routeKey, generation, sequence: 3 }).status, 'resync_required');
  gate.resolve();
  assert.equal(await resync, false);
  assert.equal(manager.getState().cursor, cursorBefore);
  assert.equal(manager.getState().resyncRequired, true);
  await manager.dispose();
});

test('route switch aborts and observes an active resync before closing its session', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const session = connector.sessions[0]!;
  const gate = deferred();
  session.resyncGate = gate.promise;
  const resync = manager.resyncActive();
  const request = session.resyncCalls.at(-1)!;

  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  assert.equal(request.signal.aborted, true);
  assert.equal(await resync, false);
  assert.equal((await switching).ok, true);
  assert.equal(session.closeCalls, 1);
  assert.equal(connector.sessions[1]?.resyncCalls.length, 1);
  assert.ok(manager.getState().diagnostics.some((entry) => entry.code === 'route_resync_cancelled_for_switch'));
  gate.resolve();
  await manager.dispose();
});

test('dispose aborts and observes an active resync before closing its session', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const session = connector.sessions[0]!;
  const gate = deferred();
  session.resyncGate = gate.promise;
  const resync = manager.resyncActive();
  const request = session.resyncCalls.at(-1)!;

  const disposing = manager.dispose();
  assert.equal(request.signal.aborted, true);
  assert.equal(await resync, false);
  await disposing;
  assert.equal(session.closeCalls, 1);
  assert.equal(manager.getState().phase, 'disposed');
  assert.ok(manager.getState().diagnostics.some((entry) => entry.code === 'route_resync_cancelled_for_dispose'));
  gate.resolve();
});

test('an active resync that ignores abort remains bounded and releases before dispose closes', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector, { disposeTimeoutMs: 20 });
  await manager.connect();
  const session = connector.sessions[0]!;
  session.resyncHonorsAbort = false;
  const gate = deferred();
  session.resyncGate = gate.promise;
  const resync = manager.resyncActive();

  const disposing = manager.dispose();
  assert.equal(await resync, false);
  await disposing;
  assert.equal(session.closeCalls, 1);
  assert.equal(manager.getState().phase, 'disposed');
  assert.equal(manager.getState().activeRouteKey, null);
  gate.resolve();
});

test('route switch clears capability readiness and publishes a changed digest with a new revision', async () => {
  const connector = new FakeConnector();
  connector.configureNextSession = (session) => {
    session.capabilityDigest = 'a'.repeat(64);
  };
  const { manager } = managerFor(connector);
  await manager.connect();
  assert.equal(manager.getState().capabilityDigest, 'a'.repeat(64));
  assert.equal(manager.getState().capabilityRevision, 1);

  const gate = deferred();
  connector.connectGate = gate.promise;
  connector.configureNextSession = (session) => {
    session.capabilityDigest = 'b'.repeat(64);
  };
  const switching = manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  while (connector.dials.length < 2) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(manager.getState().capabilitiesReady, false);
  assert.equal(manager.getState().capabilityDigest, null);

  gate.resolve();
  assert.equal((await switching).ok, true);
  const state = manager.getState();
  assert.equal(state.capabilitiesReady, true);
  assert.equal(state.capabilityDigest, 'b'.repeat(64));
  assert.equal(state.capabilityRevision, 2);
  assert.ok(state.diagnostics.some((entry) => entry.code === 'route_capabilities_changed'));
  await manager.dispose();
});

test('a session and resync capability digest mismatch fails closed before becoming ready', async () => {
  const connector = new FakeConnector();
  connector.configureNextSession = (session) => {
    session.snapshotCapabilityDigest = 'e'.repeat(64);
  };
  const { manager } = managerFor(connector, { routes: [RELAY_ROUTE] });
  const result = await manager.connect();
  assert.equal(result.ok, false);
  assert.equal(connector.dials.length, 1);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  const state = manager.getState();
  assert.equal(state.phase, 'blocked');
  assert.equal(state.capabilitiesReady, false);
  assert.equal(state.capabilityDigest, null);
  assert.equal(state.capabilityRevision, 0);
  assert.ok(state.diagnostics.some((entry) => entry.code === 'route_capability_digest_mismatch'));
});

test('active resync digest drift reconnects instead of publishing inconsistent capabilities', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector, { routes: [RELAY_ROUTE] });
  await manager.connect();
  connector.sessions[0]!.snapshotCapabilityDigest = 'e'.repeat(64);

  assert.equal(await manager.resyncActive(), false);
  const state = manager.getState();
  assert.equal(connector.dials.length, 2);
  assert.equal(state.phase, 'ready');
  assert.equal(state.activeGeneration, 2);
  assert.equal(state.capabilityDigest, 'd'.repeat(64));
  assert.equal(state.capabilityRevision, 1);
  assert.ok(state.diagnostics.some((entry) => entry.code === 'route_capability_digest_mismatch'));
  assert.ok(connector.sessions[0]?.resyncCalls.some((entry) => entry.reason === 'gap'));
  await manager.dispose();
});

test('in-flight or unknown writes block switching and transport recovery without automatic write replay', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const activeRoute = manager.getState().activeRouteKey!;
  const activeGeneration = manager.getState().activeGeneration!;
  manager.beginWrite('op-42');
  assert.equal(manager.getState().writes.inFlightOperationIds[0], 'op-42');

  const blockedSwitch = await manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  assert.equal(blockedSwitch.ok, false);
  assert.equal(blockedSwitch.reason, 'write_in_flight');
  assert.equal(connector.dials.length, 1);
  assert.equal(connector.sessions[0]?.closeCalls, 0);

  const lost = await manager.reportTransportFailure({
    routeKey: activeRoute,
    generation: activeGeneration,
    code: 'transport_offline',
    retryable: true,
  });
  assert.equal(lost.ok, false);
  assert.equal(manager.getState().phase, 'blocked');
  assert.equal(manager.getState().blockedReason, 'write_outcome_unknown');
  assert.deepEqual(manager.getState().writes.unknownOperationIds, ['op-42']);
  assert.equal(connector.dials.length, 1);
  assert.equal((await manager.connect()).ok, false);
  assert.equal(connector.dials.length, 1);

  manager.reconcileUnknown('op-42', 'applied');
  assert.equal(manager.getState().phase, 'idle');
  assert.equal((await manager.connect()).ok, true);
  assert.equal(manager.getState().writes.inFlightOperationIds.length, 0);

  manager.beginWrite('op-43');
  manager.settleWrite('op-43', 'unknown');
  assert.equal(manager.getState().phase, 'blocked');
  assert.equal(
    (await manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true })).reason,
    'write_outcome_unknown',
  );
  manager.reconcileUnknown('op-43', 'not_applied');
  assert.equal(manager.getState().phase, 'ready');
  await manager.dispose();
});

test('a close failure cannot replace the write_outcome_unknown block reason', async () => {
  const connector = new FakeConnector();
  const { manager } = managerFor(connector);
  await manager.connect();
  const activeRoute = manager.getState().activeRouteKey!;
  const activeGeneration = manager.getState().activeGeneration!;
  connector.sessions[0]!.closeFailure = new Error('close failed');
  manager.beginWrite('op-unknown');

  const lost = await manager.reportTransportFailure({
    routeKey: activeRoute,
    generation: activeGeneration,
  });
  assert.equal(lost.ok, false);
  const state = manager.getState();
  assert.equal(state.phase, 'blocked');
  assert.equal(state.blockedReason, 'write_outcome_unknown');
  assert.deepEqual(state.writes.unknownOperationIds, ['op-unknown']);
  assert.equal(state.activeRouteKey, activeRoute);
  assert.equal(state.capabilitiesReady, false);
  assert.ok(state.diagnostics.some((entry) => entry.code === 'route_close_failed'));
  assert.equal((await manager.connect()).ok, false);
});

test('transport reconnect uses a new generation and snapshot but never skips closing the failed session', async () => {
  const connector = new FakeConnector();
  const relayKey = mobileRouteKey(RELAY_ROUTE);
  const { manager } = managerFor(connector, { routes: [RELAY_ROUTE] });
  await manager.connect();
  const result = await manager.reportTransportFailure({
    routeKey: relayKey,
    generation: 1,
    code: 'relay_counterpart_offline',
    retryable: true,
  });
  assert.equal(result.ok, true);
  assert.equal(manager.getState().activeGeneration, 2);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.deepEqual(
    connector.sessions[1]?.resyncCalls.map((entry) => [entry.reason, entry.cursor]),
    [['transport_reconnect', `${relayKey}|g1|initial`]],
  );
  assert.equal(connector.dials[1]?.freshAuthentication, true);
  await manager.dispose();
});

test('a failed close blocks switching so two data routes are never active at once', async () => {
  const connector = new FakeConnector();
  connector.closeFailureForNextSession = true;
  const { manager } = managerFor(connector);
  await manager.connect();
  const originalRoute = manager.getState().activeRouteKey;
  const result = await manager.switchTo(mobileRouteKey(RELAY_ROUTE), { strict: true });
  assert.equal(result.ok, false);
  assert.equal(connector.dials.length, 1);
  assert.equal(manager.getState().phase, 'blocked');
  assert.equal(manager.getState().blockedReason, 'route_switch_failed');
  assert.equal(manager.getState().activeRouteKey, originalRoute);
  assert.equal(manager.getState().capabilitiesReady, false);
  assert.ok(manager.getState().diagnostics.some((entry) => entry.code === 'route_close_failed'));
  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  assert.equal(manager.getState().activeRouteKey, originalRoute);
});

test('a failed-candidate close retains the handle and prevents automatic fallback', async () => {
  const connector = new FakeConnector();
  connector.configureNextSession = (session) => {
    session.resyncFailure = new Error('resync failed');
    session.closeFailure = new Error('candidate close failed');
  };
  const { manager } = managerFor(connector, { routes: [SSH_ROUTE, RELAY_ROUTE] });

  const result = await manager.connect();
  assert.equal(result.ok, false);
  assert.equal(connector.dials.length, 1);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
  const state = manager.getState();
  assert.equal(state.phase, 'blocked');
  assert.equal(state.blockedReason, 'route_switch_failed');
  assert.equal(state.activeRouteKey, mobileRouteKey(SSH_ROUTE));
  assert.equal(state.activeGeneration, 1);
  assert.equal(state.capabilitiesReady, false);
  assert.ok(state.diagnostics.some((entry) => entry.code === 'route_close_failed'));
  await assert.rejects(manager.dispose(), /route_close_failed/);
  assert.equal(connector.sessions[0]?.closeCalls, 1);
});

test('invalid assumptions fail closed before routing', async () => {
  assert.throws(
    () =>
      new GatewayRouteManager({
        routes: [SSH_ROUTE, SSH_ROUTE],
        policy: {
          preferredKinds: ['ssh', 'relay'],
          allowAutomaticFallback: true,
          failureCooldownMs: 1_000,
        },
        connector: new FakeConnector(),
      }),
    /duplicate_route/,
  );
  const connector = new FakeConnector();
  connector.invalidSession = true;
  const { manager } = managerFor(connector, { routes: [RELAY_ROUTE] });
  assert.equal((await manager.connect()).ok, false);
  assert.equal(manager.getState().authenticated, false);
  assert.equal(manager.getState().phase, 'blocked');
});

test('SSH route identity includes the dedicated mobile protocol port', async () => {
  if (SSH_ROUTE.kind !== 'ssh') throw new Error('expected SSH route fixture');
  const alternatePortRoute: MobileRouteDescriptor = {
    ...SSH_ROUTE,
    mobileProtocolPort: SSH_ROUTE.mobileProtocolPort + 1,
  };
  assert.notEqual(mobileRouteKey(SSH_ROUTE), mobileRouteKey(alternatePortRoute));

  const connector = new FakeConnector();
  const { manager } = managerFor(connector, {
    routes: [SSH_ROUTE, alternatePortRoute],
  });
  const result = await manager.connect();
  assert.equal(result.ok, true);
  assert.equal(result.routeKey, mobileRouteKey(SSH_ROUTE));
  assert.equal(connector.dials.length, 1);
  assert.equal(connector.dials[0]?.routeKey, mobileRouteKey(SSH_ROUTE));

  assert.throws(
    () =>
      managerFor(new FakeConnector(), {
        routes: [SSH_ROUTE, { ...SSH_ROUTE }],
      }),
    /duplicate_route/,
  );
});
