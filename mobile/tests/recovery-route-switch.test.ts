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
import {
  createOperationRecoveryJournal,
  recoverAuthorizedRouteWithJournal,
  recoverConnectedRoute,
} from '../src/features/recovery';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';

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

function memoryStorage(): SecureKeyValueStore {
  const values = new Map<string, string>();
  return {
    async getItem(key) {
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async deleteItem(key) {
      values.delete(key);
    },
  };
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

test('durable unknown operation journal wires its IDs into the explicit route recovery fence', async () => {
  const journal = createOperationRecoveryJournal(
    {
      gatewayId: 'gw:v1:11111111-1111-4111-8111-111111111111',
      deviceId: 'dev:v1:22222222-2222-4222-8222-222222222222',
      userScope: `usr:v1:${'a'.repeat(64)}`,
    },
    { storage: memoryStorage() },
  );
  await journal.begin(
    {
      domain: 'model',
      operationId: OP_UNKNOWN,
      method: 'models.chat.send',
      targetId: null,
      fingerprint: 'f'.repeat(64),
      phase: 'send',
      promptId: 'prompt:v1:66666666-6666-4666-8666-666666666666',
      promptOperationIds: [],
      createOperationId: null,
      chatId: null,
      attemptId: null,
      recordedAt: NOW,
    },
    { exclusiveDomain: 'model' },
  );
  const connector = new FakeConnector();
  const manager = managerFor(connector);
  const result = await recoverAuthorizedRouteWithJournal({
    manager,
    journal,
    routeKey: mobileRouteKey(SSH_ROUTE),
    strict: true,
  });
  assert.equal(result.ok, true);
  assert.equal(connector.dials.length, 1);
  assert.deepEqual(manager.getState().writes.unknownOperationIds, [OP_UNKNOWN]);
  assert.throws(() => manager.beginWrite(OP_NEW), /write_outcome_unknown/);
  await manager.dispose();
});

test('production recovery dialer adapter keeps strict route selection and does not close a committed connection', async () => {
  const journal = createOperationRecoveryJournal(
    {
      gatewayId: 'gw:v1:11111111-1111-4111-8111-111111111111',
      deviceId: 'dev:v1:22222222-2222-4222-8222-222222222222',
      userScope: `usr:v1:${'a'.repeat(64)}`,
    },
    { storage: memoryStorage() },
  );
  const dials: string[] = [];
  let disconnects = 0;
  const result = await recoverConnectedRoute({
    routes: [RELAY_ROUTE, SSH_ROUTE],
    routeKey: mobileRouteKey(SSH_ROUTE),
    journal,
    dialer: {
      async connect(routeKey) {
        dials.push(routeKey);
        return { connectionEpoch: 'epoch-2', capabilityDigest: 'b'.repeat(64) };
      },
      async disconnect() {
        disconnects += 1;
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.routeKey, mobileRouteKey(SSH_ROUTE));
  assert.deepEqual(dials, [mobileRouteKey(SSH_ROUTE)]);
  assert.equal(disconnects, 0);
});
