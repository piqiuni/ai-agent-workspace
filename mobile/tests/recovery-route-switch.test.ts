import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileRouteDescriptor } from '../src/security/contracts';
import { GatewayRouteManager } from '../src/transport/routes/routeManager';
import { mobileRouteKey } from '../src/transport/routes/routeSelection';
import type {
  RouteConnector,
  RouteConnectInput,
  RouteResyncRequest,
  RouteResyncSnapshot,
  RouteSession,
} from '../src/transport/routes/types';

const NOW = 1_800_000_000_000;
const OP_UNKNOWN = '11111111-1111-4111-8111-111111111111';
const OP_NEW = '22222222-2222-4222-8222-222222222222';

const RELAY_ROUTE: MobileRouteDescriptor = {
  kind: 'relay',
  origin: 'wss://relay.example.test',
  routeId: 'route_recovery_012345',
};

const SSH_ROUTE: MobileRouteDescriptor = {
  kind: 'ssh',
  host: 'windows.example.test',
  port: 2222,
  username: 'sovrel-mobile',
  mobileProtocolPort: 19443,
  hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
};

class FakeSession implements RouteSession {
  readonly authenticated = true as const;
  readonly protocolVersion = 1 as const;
  readonly capabilityDigest = 'd'.repeat(64);
  readonly resyncCalls: RouteResyncRequest[] = [];
  closeCalls = 0;

  constructor(readonly routeKey: string) {}

  async resync(request: RouteResyncRequest): Promise<RouteResyncSnapshot> {
    this.resyncCalls.push(request);
    return {
      authenticated: true,
      cursor: `${this.routeKey}:g${request.generation}:${request.reason}`,
      capabilityDigest: this.capabilityDigest,
    };
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

class FakeConnector implements RouteConnector {
  readonly dials: RouteConnectInput[] = [];
  readonly sessions: FakeSession[] = [];

  async connect(input: RouteConnectInput): Promise<RouteSession> {
    this.dials.push(input);
    const session = new FakeSession(input.routeKey);
    this.sessions.push(session);
    return session;
  }
}

function managerFor(connector: FakeConnector): GatewayRouteManager {
  return new GatewayRouteManager({
    routes: [RELAY_ROUTE, SSH_ROUTE],
    policy: {
      preferredKinds: ['relay', 'ssh'],
      allowAutomaticFallback: true,
      failureCooldownMs: 10_000,
    },
    connector,
    now: () => NOW,
  });
}

test('explicit recovery switch uses a fresh authorized route while default switch and writes stay blocked', async () => {
  const connector = new FakeConnector();
  const manager = managerFor(connector);
  const relayKey = mobileRouteKey(RELAY_ROUTE);
  const sshKey = mobileRouteKey(SSH_ROUTE);

  const connected = await manager.connect();
  assert.equal(connected.ok, true);
  manager.beginWrite(OP_UNKNOWN);
  const interrupted = await manager.reportTransportFailure({
    routeKey: relayKey,
    generation: manager.getState().activeGeneration!,
    code: 'transport_offline',
  });
  assert.equal(interrupted.ok, false);
  assert.deepEqual(manager.getState().writes.unknownOperationIds, [OP_UNKNOWN]);
  assert.equal(manager.getState().blockedReason, 'write_outcome_unknown');
  const dialsAfterInterruption = connector.dials.length;

  const automatic = await manager.switchTo(sshKey);
  assert.equal(automatic.ok, false);
  assert.equal(automatic.reason, 'write_outcome_unknown');
  assert.equal(connector.dials.length, dialsAfterInterruption);

  const recovery = await manager.switchTo(sshKey, { recovery: true, strict: true });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.routeKey, sshKey);
  assert.equal(connector.dials.length, dialsAfterInterruption + 1);
  assert.equal(connector.dials.at(-1)?.freshAuthentication, true);
  assert.equal(connector.sessions.at(-1)?.resyncCalls[0]?.reason, 'route_switch');
  assert.equal(manager.getState().phase, 'ready');
  assert.equal(manager.getState().authenticated, true);
  assert.deepEqual(manager.getState().writes.unknownOperationIds, [OP_UNKNOWN]);
  assert.equal(manager.getState().blockedReason, 'write_outcome_unknown');
  assert.throws(() => manager.beginWrite(OP_NEW), /write_outcome_unknown/);
  assert.equal(await manager.resyncActive(), true);
  assert.equal(connector.sessions.at(-1)?.resyncCalls.length, 2);

  manager.reconcileUnknown(OP_UNKNOWN, 'applied');
  assert.equal(manager.getState().blockedReason, null);
  assert.equal(manager.getState().phase, 'ready');
  assert.doesNotThrow(() => manager.beginWrite(OP_NEW));
  manager.settleWrite(OP_NEW, 'not_dispatched');
  await manager.dispose();
});

test('app restart restores unknown writes, blocks automatic connect, and permits only explicit read-only route recovery', async () => {
  const connector = new FakeConnector();
  const manager = managerFor(connector);
  const sshKey = mobileRouteKey(SSH_ROUTE);
  manager.restoreUnknownWrites([OP_UNKNOWN]);

  const automatic = await manager.connect();
  assert.equal(automatic.ok, false);
  assert.equal(connector.dials.length, 0);
  assert.equal(manager.getState().blockedReason, 'write_outcome_unknown');

  const recovery = await manager.switchTo(sshKey, { recovery: true, strict: true });
  assert.equal(recovery.ok, true);
  assert.equal(connector.dials.length, 1);
  assert.equal(manager.getState().authenticated, true);
  assert.throws(() => manager.beginWrite(OP_NEW), /write_outcome_unknown/);
  await manager.dispose();
});

test('recovery switch still rejects in-flight writes and invalid restored operation ids', async () => {
  const connector = new FakeConnector();
  const manager = managerFor(connector);
  const sshKey = mobileRouteKey(SSH_ROUTE);
  await manager.connect();
  manager.beginWrite(OP_NEW);
  const blocked = await manager.switchTo(sshKey, { recovery: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'write_in_flight');
  assert.equal(connector.dials.length, 1);
  manager.settleWrite(OP_NEW, 'not_dispatched');
  await manager.dispose();

  const restored = managerFor(new FakeConnector());
  assert.throws(() => restored.restoreUnknownWrites(['bad\u0000id']), /invalid_operation_id/);
  assert.throws(
    () => restored.restoreUnknownWrites(Array.from({ length: 1_001 }, () => OP_NEW)),
    /invalid_operation_ids/,
  );
  await restored.dispose();
});
