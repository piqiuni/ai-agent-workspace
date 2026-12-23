import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { InMemoryConnectionMetadataStore } from '../src/features/connect/connectionStore';
import {
  authenticatedConnectionRecoveryScope,
  readAutomaticConnectionRecoveryBlock,
  readConnectionRecovery,
  recoverConnectionOnRoute,
} from '../src/features/connect/connectionRecovery';
import {
  createPersistentUnknownWriteGuard,
  loadComposerConnectionUnknownOperationIds,
} from '../src/features/composer/unknownWriteGuard';
import { loadSecureInboxRecoveryStore } from '../src/features/inbox/secureRecoveryStore';
import type { GatewayConnectionController } from '../src/features/connect/connectionController';
import type {
  GatewayRouteChannel,
  SshRouteDialInput,
} from '../src/features/connect/routeDialer';
import type {
  AutomaticConnectionBlock,
  ConnectionState,
} from '../src/features/connect/types';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import {
  createOperationRecoveryJournal,
  operationRecoveryScopeKey,
  type OperationRecoveryScope,
} from '../src/features/recovery';
import { mobileRouteKey } from '../src/transport/routes/routeSelection';
import {
  FakeClock,
  FakeE2eeFactory,
  FakeNativeSecurityAdapter,
  FakeProtocolFactory,
  FakeRelayChannel,
  FakeRelayDialer,
  FakeScheduler,
  NOW,
  approvedRecord,
  controllerFor,
} from './connect-test-helpers';

const OP_UNKNOWN = '11111111-1111-4111-8111-111111111111';
const OP_COMPOSER = '22222222-2222-4222-8222-222222222222';
const OP_INBOX = '33333333-3333-4333-8333-333333333333';
const OP_COMPOSER_PENDING = '44444444-4444-4444-8444-444444444444';
const OP_COMPOSER_B = '55555555-5555-4555-8555-555555555555';
const SSH_ROUTE = Object.freeze({
  kind: 'ssh' as const,
  host: 'studio.example.com',
  port: 22,
  username: 'sovrel-mobile-test',
  hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
  mobileProtocolPort: 19_443,
});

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

async function recoveryStack(options: {
  readonly automaticConnectionBlock?: (input: {
    readonly record: Awaited<ReturnType<typeof approvedRecord>>;
    readonly getState: () => ConnectionState;
  }) => () => AutomaticConnectionBlock | null | Promise<AutomaticConnectionBlock | null>;
} = {}) {
  const clock = new FakeClock();
  const security = new FakeNativeSecurityAdapter(clock.now);
  const store = new InMemoryConnectionMetadataStore();
  const baseRecord = await approvedRecord(security, store, clock.now);
  const record = Object.freeze({
    ...baseRecord,
    routes: Object.freeze([...baseRecord.routes, SSH_ROUTE]),
  });
  const relay = new FakeRelayDialer();
  const e2ee = new FakeE2eeFactory();
  const protocol = new FakeProtocolFactory();
  const inputs: SshRouteDialInput[] = [];
  const sshChannels: FakeRelayChannel[] = [];
  const ssh = {
    async dial(input: SshRouteDialInput): Promise<GatewayRouteChannel> {
      inputs.push(input);
      const channel = new FakeRelayChannel();
      sshChannels.push(channel);
      return channel as GatewayRouteChannel;
    },
  };
  let controller!: GatewayConnectionController;
  const automaticConnectionBlock = options.automaticConnectionBlock?.({
    record,
    getState: () => controller.getState(),
  });
  const scheduler = new FakeScheduler(clock);
  controller = controllerFor(
    record,
    security,
    relay,
    e2ee,
    protocol,
    scheduler,
    clock,
    store,
    undefined,
    ssh,
    automaticConnectionBlock,
  );
  return {
    clock,
    security,
    store,
    record,
    relay,
    e2ee,
    protocol,
    inputs,
    sshChannels,
    scheduler,
    controller,
  };
}

async function seedModelUnknown(scope: OperationRecoveryScope, storage: SecureKeyValueStore) {
  await createOperationRecoveryJournal(scope, { storage }).begin({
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
  });
}

async function seedComposerUnknown(scope: OperationRecoveryScope, storage: SecureKeyValueStore) {
  await createPersistentUnknownWriteGuard(
    { ...scope, sessionId: 'sess:v1:connection-fence' },
    { storage },
  ).record(OP_COMPOSER);
}

async function seedInboxUnknown(scope: OperationRecoveryScope, storage: SecureKeyValueStore) {
  const inbox = await loadSecureInboxRecoveryStore(
    `real:scope:${operationRecoveryScopeKey(scope)}`,
    storage,
  );
  await inbox.write([
    {
      itemId: 'item-connection-fence',
      operationId: OP_INBOX,
      revision: 1,
      status: 'outcome_unknown',
    },
  ]);
}

async function seedLegacyInboxUnknown(
  scope: OperationRecoveryScope,
  storage: SecureKeyValueStore,
) {
  const legacy = await loadSecureInboxRecoveryStore(
    `real:${scope.gatewayId}:${scope.deviceId}`,
    storage,
  );
  await legacy.write([
    {
      itemId: 'item-legacy-connection-fence',
      operationId: OP_INBOX,
      revision: 1,
      status: 'outcome_unknown',
    },
  ]);
}

test('recovery scope comes only from an authenticated gateway, device and opaque user scope', async () => {
  const stack = await recoveryStack();
  const initial = stack.controller.getState();
  assert.equal(authenticatedConnectionRecoveryScope(stack.record, initial), null);
  const ready = await stack.controller.connect();
  const scope = authenticatedConnectionRecoveryScope(stack.record, ready);
  assert.deepEqual(scope, {
    gatewayId: stack.record.gateway.id,
    deviceId: stack.record.deviceId,
    userScope: ready.userScope,
  });
  assert.equal(
    authenticatedConnectionRecoveryScope(stack.record, { ...ready, userScope: undefined }),
    null,
  );
  assert.equal(
    authenticatedConnectionRecoveryScope(stack.record, { ...ready, deviceId: 'dev:other' }),
    null,
  );
  assert.equal(
    authenticatedConnectionRecoveryScope(stack.record, { ...ready, lastConnectedAt: undefined }),
    null,
  );
  await stack.controller.dispose();
});

test('durable unknown operation blocks automatic reconnect and explicit recovery uses the route fence', async () => {
  const stack = await recoveryStack();
  const verifiedBefore = stack.security.verifyCalls;
  const ready = await stack.controller.connect();
  const scope = authenticatedConnectionRecoveryScope(stack.record, ready);
  assert.ok(scope);
  const storage = memoryStorage();
  const journal = createOperationRecoveryJournal(scope, { storage });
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
  const read = await readConnectionRecovery({
    record: stack.record,
    state: ready,
    storage,
  });
  assert.equal(read.status, 'ready');
  if (read.status === 'ready') {
    assert.deepEqual(read.unknownOperationIds, [OP_UNKNOWN]);
    assert.equal(read.block, 'write_outcome_unknown');
  }

  const result = await recoverConnectionOnRoute({
    record: stack.record,
    state: ready,
    routeKey: mobileRouteKey(SSH_ROUTE),
    storage,
    controller: stack.controller,
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.unknownOperationIds, [OP_UNKNOWN]);
    assert.equal(result.block, 'write_outcome_unknown');
  }
  assert.equal(stack.controller.getState().phase, 'ready');
  assert.equal(stack.controller.getState().route?.kind, 'ssh');
  assert.equal(stack.relay.dialCalls, 1);
  assert.equal(stack.relay.channels[0]?.closeCalls[0]?.reason, 'client_disconnect');
  assert.equal(stack.inputs.length, 1);
  assert.equal(stack.security.verifyCalls, verifiedBefore + 2);
  assert.equal(stack.e2ee.starts, 2);
  assert.equal(stack.protocol.creates, 2);
  assert.equal((await journal.load())[0]?.state, 'outcome_unknown');
  await stack.controller.dispose();
});

test('in-flight write promoted to unknown blocks automatic reconnect and default route switch until explicit recovery', async () => {
  const storage = memoryStorage();
  const stack = await recoveryStack({
    automaticConnectionBlock: ({ record, getState }) => () =>
      readAutomaticConnectionRecoveryBlock({
        record,
        state: getState(),
        storage,
      }),
  });
  const ready = await stack.controller.connectRoute(mobileRouteKey(SSH_ROUTE));
  assert.equal(ready.phase, 'ready');
  assert.equal(ready.route?.kind, 'ssh');
  assert.equal(stack.relay.dialCalls, 0);
  assert.equal(stack.inputs.length, 1);
  const scope = authenticatedConnectionRecoveryScope(stack.record, ready);
  assert.ok(scope);
  const journal = createOperationRecoveryJournal(scope, { storage });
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
  stack.sshChannels[0]?.serverClose({ code: 1006, reason: 'transport_offline' });
  const deadline = Date.now() + 1_500;
  while (stack.controller.getState().failure?.code !== 'write_outcome_unknown') {
    if (Date.now() >= deadline) throw new Error('timed out waiting for durable recovery fence');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(stack.controller.getState().phase, 'offline');
  assert.equal(stack.relay.dialCalls, 0);
  assert.equal(stack.inputs.length, 1);
  assert.equal(stack.scheduler.pending.filter((entry) => !entry.cancelled).length, 0);
  assert.equal((await journal.load())[0]?.state, 'outcome_unknown');

  const automatic = await stack.controller.connect();
  assert.equal(automatic.failure?.code, 'write_outcome_unknown');
  assert.equal(stack.relay.dialCalls, 0);
  assert.equal(stack.inputs.length, 1);

  const relayRoute = stack.record.routes.find((route) => route.kind === 'relay');
  assert.ok(relayRoute);
  const explicit = await recoverConnectionOnRoute({
    record: stack.record,
    state: stack.controller.getState(),
    routeKey: mobileRouteKey(relayRoute),
    storage,
    controller: stack.controller,
  });
  assert.equal(explicit.ok, true);
  assert.equal(stack.controller.getState().route?.kind, 'relay');
  assert.equal(stack.relay.dialCalls, 1);
  assert.equal(stack.inputs.length, 1);
  await stack.controller.dispose();
});

async function exerciseUnionFence(
  seed: (scope: OperationRecoveryScope, storage: SecureKeyValueStore) => Promise<void>,
  label: string,
  verifyAfterRecovery?: (
    scope: OperationRecoveryScope,
    storage: SecureKeyValueStore,
  ) => Promise<void>,
): Promise<void> {
  const storage = memoryStorage();
  const stack = await recoveryStack({
    automaticConnectionBlock: ({ record, getState }) => () =>
      readAutomaticConnectionRecoveryBlock({
        record,
        state: getState(),
        storage,
      }),
  });
  const ready = await stack.controller.connectRoute(mobileRouteKey(SSH_ROUTE));
  const scope = authenticatedConnectionRecoveryScope(stack.record, ready);
  assert.ok(scope, label);
  await seed(scope, storage);
  stack.sshChannels[0]?.serverClose({ code: 1006, reason: 'transport_offline' });
  const deadline = Date.now() + 1_500;
  while (stack.controller.getState().failure?.code !== 'write_outcome_unknown') {
    if (Date.now() >= deadline) throw new Error(`${label}: timed out waiting for recovery fence`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(stack.controller.getState().phase, 'offline', label);
  assert.equal(stack.relay.dialCalls, 0, label);
  assert.equal(stack.inputs.length, 1, label);
  assert.equal(stack.scheduler.pending.filter((entry) => !entry.cancelled).length, 0, label);

  const automatic = await stack.controller.connect();
  assert.equal(automatic.failure?.code, 'write_outcome_unknown', label);
  assert.equal(stack.relay.dialCalls, 0, label);
  assert.equal(stack.inputs.length, 1, label);
  const relayRoute = stack.record.routes.find((route) => route.kind === 'relay');
  assert.ok(relayRoute, label);
  const explicit = await recoverConnectionOnRoute({
    record: stack.record,
    state: stack.controller.getState(),
    routeKey: mobileRouteKey(relayRoute),
    storage,
    controller: stack.controller,
  });
  assert.equal(explicit.ok, true, label);
  assert.equal(stack.controller.getState().route?.kind, 'relay', label);
  assert.equal(stack.relay.dialCalls, 1, label);
  assert.equal(stack.inputs.length, 1, label);
  if (verifyAfterRecovery) await verifyAfterRecovery(scope, storage);
  await stack.controller.dispose();
}

test('production connection fence unions Composer, Inbox and Model unknowns and allows only explicit recovery', async () => {
  await exerciseUnionFence(seedComposerUnknown, 'Composer unknown');
  await exerciseUnionFence(seedInboxUnknown, 'Inbox unknown');
  await exerciseUnionFence(seedModelUnknown, 'Model unknown');
  await exerciseUnionFence(async (scope, storage) => {
    await seedComposerUnknown(scope, storage);
    await seedInboxUnknown(scope, storage);
    await seedModelUnknown(scope, storage);
  }, 'all domains unknown');
});

test('Composer connection aggregate includes pending writes and removes them after settlement', async () => {
  const storage = memoryStorage();
  const scope: OperationRecoveryScope = {
    gatewayId: 'gw:v1:11111111-1111-4111-8111-111111111111',
    deviceId: 'dev:v1:22222222-2222-4222-8222-222222222222',
    userScope: `usr:v1:${'a'.repeat(64)}`,
  };
  const guard = createPersistentUnknownWriteGuard(
    { ...scope, sessionId: 'sess:v1:pending-aggregate' },
    { storage },
  );
  await guard.beginPending({
    operationId: OP_COMPOSER_PENDING,
    method: 'sessions.send',
    target: 'sess:v1:pending-aggregate',
    fingerprint: 'd'.repeat(64),
  });
  assert.deepEqual(
    await loadComposerConnectionUnknownOperationIds(scope, storage),
    [OP_COMPOSER_PENDING],
  );
  await guard.settlePending(OP_COMPOSER_PENDING);
  assert.deepEqual(await loadComposerConnectionUnknownOperationIds(scope, storage), []);
});

test('multi-session Composer aggregate survives reload and settling another session', async () => {
  const storage = memoryStorage();
  const stack = await recoveryStack();
  const ready = await stack.controller.connect();
  const connectionScope = authenticatedConnectionRecoveryScope(stack.record, ready);
  assert.ok(connectionScope);
  const scopeA = { ...connectionScope, sessionId: 'sess:v1:session-a' };
  const scopeB = { ...connectionScope, sessionId: 'sess:v1:session-b' };
  const guardA = createPersistentUnknownWriteGuard(scopeA, { storage });
  const guardB = createPersistentUnknownWriteGuard(scopeB, { storage });
  await guardA.record(OP_COMPOSER);
  await guardB.record(OP_COMPOSER_B);

  const reloadA = createPersistentUnknownWriteGuard(scopeA, { storage });
  const reloadB = createPersistentUnknownWriteGuard(scopeB, { storage });
  await Promise.all([reloadA.load(), reloadB.load()]);
  let read = await readConnectionRecovery({
    record: stack.record,
    state: ready,
    storage,
  });
  assert.equal(read.status, 'ready');
  if (read.status === 'ready') {
    assert.deepEqual(read.unknownOperationIds, [OP_COMPOSER, OP_COMPOSER_B]);
  }

  await reloadB.settlePending(OP_COMPOSER_B);
  read = await readConnectionRecovery({ record: stack.record, state: ready, storage });
  assert.equal(read.status, 'ready');
  if (read.status === 'ready') assert.deepEqual(read.unknownOperationIds, [OP_COMPOSER]);
  await reloadA.load();
  read = await readConnectionRecovery({ record: stack.record, state: ready, storage });
  assert.equal(read.status, 'ready');
  if (read.status === 'ready') assert.deepEqual(read.unknownOperationIds, [OP_COMPOSER]);
  await stack.controller.dispose();
});

test('unmigrated legacy Inbox guard blocks automatic reconnect and migrates at the connection fence', async () => {
  await exerciseUnionFence(
    seedLegacyInboxUnknown,
    'unmigrated legacy Inbox unknown',
    async (scope, storage) => {
      const migrated = await loadSecureInboxRecoveryStore(
        `real:scope:${operationRecoveryScopeKey(scope)}`,
        storage,
      );
      assert.deepEqual(migrated.read(), [
        {
          itemId: 'item-legacy-connection-fence',
          operationId: OP_INBOX,
          revision: 1,
          status: 'outcome_unknown',
        },
      ]);
    },
  );
});

test('connection recovery fence isolates all three domain stores by authenticated scope and revocation', async () => {
  const storage = memoryStorage();
  const stack = await recoveryStack();
  const ready = await stack.controller.connect();
  const scope = authenticatedConnectionRecoveryScope(stack.record, ready);
  assert.ok(scope);
  const foreign: OperationRecoveryScope = {
    gatewayId: 'gw:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    deviceId: 'dev:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    userScope: `usr:v1:${'b'.repeat(64)}`,
  };
  await seedModelUnknown(foreign, storage);
  await seedComposerUnknown(foreign, storage);
  await seedInboxUnknown(foreign, storage);
  const isolated = await readConnectionRecovery({
    record: stack.record,
    state: ready,
    storage,
  });
  assert.equal(isolated.status, 'ready');
  if (isolated.status === 'ready') assert.deepEqual(isolated.unknownOperationIds, []);

  await seedModelUnknown(scope, storage);
  await seedComposerUnknown(scope, storage);
  await seedInboxUnknown(scope, storage);
  const union = await readConnectionRecovery({
    record: stack.record,
    state: ready,
    storage,
  });
  assert.equal(union.status, 'ready');
  if (union.status === 'ready') {
    assert.deepEqual(union.unknownOperationIds, [OP_UNKNOWN, OP_COMPOSER, OP_INBOX]);
  }
  const revoked = await readConnectionRecovery({
    record: stack.record,
    state: {
      ...ready,
      phase: 'revoked',
      authenticated: false,
      deviceStatus: 'revoked',
      userScope: undefined,
    },
    storage,
  });
  assert.equal(revoked.status, 'unscoped');
  await stack.controller.dispose();
});

test('connection recovery fence fails closed when any domain store is unreadable', async () => {
  const stack = await recoveryStack();
  const ready = await stack.controller.connect();
  const prefixes = [
    'sovrel.mobile.recovery.operation-journal.v1.',
    'sovrel.composer.connection-unknown-writes.v1.',
    'sovrel.mobile.inbox.v1.',
  ] as const;
  for (const prefix of prefixes) {
    const base = memoryStorage();
    const storage: SecureKeyValueStore = {
      async getItem(key) {
        if (key.startsWith(prefix)) throw new Error('secure store unavailable');
        return base.getItem(key);
      },
      setItem: (key, value) => base.setItem(key, value),
      deleteItem: (key) => base.deleteItem(key),
    };
    const read = await readConnectionRecovery({
      record: stack.record,
      state: ready,
      storage,
    });
    assert.equal(read.status, 'unavailable', prefix);
    assert.equal(
      await readAutomaticConnectionRecoveryBlock({
        record: stack.record,
        state: ready,
        storage,
      }),
      'recovery_unavailable',
      prefix,
    );
  }
  await stack.controller.dispose();
});

test('unreadable journal and unauthenticated scope fail closed before disconnecting', async () => {
  const stack = await recoveryStack();
  const ready = await stack.controller.connect();
  const unreadable: SecureKeyValueStore = {
    async getItem() {
      throw new Error('secure_store_unavailable');
    },
    async setItem() {
      throw new Error('secure_store_unavailable');
    },
    async deleteItem() {
      throw new Error('secure_store_unavailable');
    },
  };
  const unavailable = await recoverConnectionOnRoute({
    record: stack.record,
    state: ready,
    routeKey: mobileRouteKey(SSH_ROUTE),
    storage: unreadable,
    controller: stack.controller,
  });
  assert.deepEqual(unavailable, { ok: false, reason: 'journal_unavailable' });
  assert.equal(stack.controller.getState().phase, 'ready');
  assert.equal(stack.relay.channels[0]?.closeCalls.length, 0);

  const unscoped = await recoverConnectionOnRoute({
    record: stack.record,
    state: { ...ready, userScope: undefined },
    routeKey: mobileRouteKey(SSH_ROUTE),
    storage: memoryStorage(),
    controller: stack.controller,
  });
  assert.deepEqual(unscoped, { ok: false, reason: 'unscoped' });
  assert.equal(stack.relay.channels[0]?.closeCalls.length, 0);
  assert.equal(stack.inputs.length, 0);
  await stack.controller.dispose();
});

test('connection UI exposes only journal-authorized route recovery actions', () => {
  const screen = readFileSync(
    new URL('../src/features/connect/ConnectionScreen.tsx', import.meta.url),
    'utf8',
  );
  const actions = readFileSync(
    new URL('../src/features/connect/ConnectionRecoveryActions.tsx', import.meta.url),
    'utf8',
  );
  const provider = readFileSync(
    new URL('../src/features/connect/ConnectionProvider.tsx', import.meta.url),
    'utf8',
  );
  assert.match(screen, /<ConnectionRecoveryActions/);
  assert.match(screen, /automaticConnectBlocked/);
  assert.match(actions, /record\.routes\.map/);
  assert.match(actions, /onRecoverRoute\(routeKey\)/);
  assert.match(actions, /testID=\{`recover-route-/);
  assert.doesNotMatch(actions, /selectGatewayRoute/);
  assert.match(provider, /readAutomaticConnectionRecoveryBlock/);
  assert.match(provider, /automaticConnectionBlock,/);
  assert.match(provider, /recoverConnectionOnRoute\(/);
});
