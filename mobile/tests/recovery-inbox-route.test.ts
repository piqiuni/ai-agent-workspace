import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../src/features/connect';
import { InboxController, MemoryInboxRecoveryStore } from '../src/features/inbox/inboxController';
import {
  createRealInboxGatewayClient,
  inboxLegacyPartitionKey,
  inboxPartitionKey,
} from '../src/features/inbox/realGatewayClient';
import {
  createUnreadableInboxRecoveryStore,
  inboxRecoveryStorageKey,
  loadSecureInboxRecoveryStore,
} from '../src/features/inbox/secureRecoveryStore';
import type {
  InboxGatewayClient,
  InboxOperationResolution,
  MobileInboxItem,
} from '../src/features/inbox/types';
import { clearsRecoveryCacheOnInvalidation } from '../src/features/recovery';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';

const GATEWAY = 'gw:v1:11111111-1111-4111-8111-111111111111';
const DEVICE = 'dev:v1:22222222-2222-4222-8222-222222222222';
const USER_A = `usr:v1:${'a'.repeat(64)}`;
const USER_B = `usr:v1:${'b'.repeat(64)}`;
const GRANT = 'c'.repeat(64);
const NOW = 1_800_000_000_000;
const OP_A = '33333333-3333-4333-8333-333333333333';
const OP_B = '44444444-4444-4444-8444-444444444444';
const ITEM_ID = 'approval-integration';

function readySource(input: {
  readonly userScope?: string;
  readonly routeKind?: 'relay' | 'ssh';
  readonly epoch?: string;
} = {}): GatewaySourceRealReady {
  const userScope = input.userScope ?? USER_A;
  const routeKind = input.routeKind ?? 'relay';
  const epoch = input.epoch ?? 'epoch-1';
  return {
    mode: 'real-ready',
    gateway: {
      id: GATEWAY,
      displayName: 'Isolated Gateway',
      keyFingerprint: 'd'.repeat(64),
    },
    deviceId: DEVICE,
    connection: {
      gatewayId: GATEWAY,
      deviceId: DEVICE,
      connectionId: `conn-${routeKind}-${epoch}`,
      connectionEpoch: epoch,
      capabilitySetDigest: GRANT,
      userScope,
      protocolVersion: 1,
      gatewayVersion: '0.1.73-test',
      routeKind,
      authenticatedAt: 1,
    },
    capabilities: [],
    cacheScope: {
      kind: 'trusted-read-only',
      gatewayId: GATEWAY,
      deviceId: DEVICE,
      connectionEpoch: epoch,
      userScope,
      readOnly: true,
    },
    instanceMarker: 'gw-test/dev-test/conn-test',
    subscribeInvalidation: () => () => undefined,
    request: async () => {
      throw new Error('not used');
    },
    openStream: async () => {
      throw new Error('not used');
    },
  };
}

function notReadySource(
  retained: GatewaySourceRealReady,
  reason: 'offline' | 'revoked',
): GatewaySource {
  return {
    mode: 'real-not-ready',
    reason,
    error: null,
    gateway: retained.gateway,
    deviceId: retained.deviceId,
    capabilities: [],
    cacheScope: reason === 'offline' ? retained.cacheScope : { kind: 'do-not-persist', readOnly: true },
    instanceMarker: retained.instanceMarker,
    subscribeInvalidation: () => () => undefined,
  };
}

function item(): MobileInboxItem {
  return {
    id: ITEM_ID,
    kind: 'approval',
    title: 'Isolated approval',
    summary: 'Reversible fixture',
    sessionId: null,
    workspaceLabel: 'Workspace',
    hostLabel: 'Host',
    createdAt: NOW - 1_000,
    expiresAt: NOW + 60_000,
    severity: 'warning',
    allowedActions: ['approve', 'deny'],
    requiresConfirmation: false,
    revision: 1,
    status: 'open',
    form: [],
  };
}

function memoryStorage(): SecureKeyValueStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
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

test('Inbox recovery partition follows server-derived user scope while route switch keeps the guard and clears route cache', async () => {
  const relay = readySource();
  const ssh = readySource({ routeKind: 'ssh', epoch: 'epoch-2' });
  const userB = readySource({ userScope: USER_B });
  const offline = notReadySource(relay, 'offline');
  const revoked = notReadySource(relay, 'revoked');

  const relayPartition = inboxPartitionKey(relay, 'ready');
  assert.equal(inboxPartitionKey(ssh, 'ready'), relayPartition);
  assert.equal(inboxPartitionKey(offline, 'ready'), relayPartition);
  assert.notEqual(inboxPartitionKey(userB, 'ready'), relayPartition);
  assert.equal(inboxPartitionKey(revoked, 'ready'), 'blocked:unscoped');
  assert.notEqual(inboxPartitionKey(revoked, 'ready'), relayPartition);

  const storage = memoryStorage();
  const relayRecovery = await loadSecureInboxRecoveryStore(relayPartition, storage);
  await relayRecovery.write([
    {
      itemId: ITEM_ID,
      operationId: OP_A,
      revision: 1,
      status: 'outcome_unknown',
    },
  ]);
  const userBRecovery = await loadSecureInboxRecoveryStore(
    inboxPartitionKey(userB, 'ready'),
    storage,
  );
  assert.deepEqual(userBRecovery.read(), []);
  const sshRecovery = await loadSecureInboxRecoveryStore(
    inboxPartitionKey(ssh, 'ready'),
    storage,
  );
  assert.equal(sshRecovery.read()[0]?.operationId, OP_A);
  assert.equal(clearsRecoveryCacheOnInvalidation('replaced'), true);
  assert.equal(clearsRecoveryCacheOnInvalidation('revoked'), true);
  assert.equal(clearsRecoveryCacheOnInvalidation('offline'), false);
});

test('Inbox migrates legacy gateway/device recovery keys and fails closed when scoped user identity is missing', async () => {
  const relay = readySource();
  const scoped = inboxPartitionKey(relay, 'ready');
  const legacy = inboxLegacyPartitionKey(relay);
  assert.ok(legacy);
  const storage = memoryStorage();
  await (
    await loadSecureInboxRecoveryStore(legacy, storage)
  ).write([
    { itemId: ITEM_ID, operationId: OP_A, revision: 1, status: 'outcome_unknown' },
  ]);
  const migrated = await loadSecureInboxRecoveryStore(scoped, storage, legacy);
  assert.equal(migrated.read()[0]?.operationId, OP_A);
  assert.equal(storage.values.has(inboxRecoveryStorageKey(scoped)), true);
  assert.equal(storage.values.has(inboxRecoveryStorageKey(legacy)), false);

  const corruptStorage = memoryStorage();
  await (
    await loadSecureInboxRecoveryStore(legacy, corruptStorage)
  ).write([
    { itemId: ITEM_ID, operationId: OP_A, revision: 1, status: 'outcome_unknown' },
  ]);
  corruptStorage.values.set(inboxRecoveryStorageKey(scoped), '{corrupt');
  const corrupt = await loadSecureInboxRecoveryStore(scoped, corruptStorage, legacy);
  assert.throws(() => corrupt.read(), /inbox_recovery_unavailable/);

  const fallbackStorage = memoryStorage();
  await (
    await loadSecureInboxRecoveryStore(legacy, fallbackStorage)
  ).write([
    { itemId: ITEM_ID, operationId: OP_A, revision: 1, status: 'outcome_unknown' },
  ]);
  let failWrite = true;
  const fallback = await loadSecureInboxRecoveryStore(
    scoped,
    {
      getItem: (key) => fallbackStorage.getItem(key),
      async setItem(key, value) {
        if (failWrite) {
          failWrite = false;
          throw new Error('migration write failed');
        }
        await fallbackStorage.setItem(key, value);
      },
      deleteItem: (key) => fallbackStorage.deleteItem(key),
    },
    legacy,
  );
  assert.equal(fallback.read()[0]?.operationId, OP_A);
  assert.equal(fallbackStorage.values.has(inboxRecoveryStorageKey(scoped)), false);

  const missingScope = {
    ...relay,
    connection: { ...relay.connection, userScope: undefined },
    cacheScope: { kind: 'do-not-persist' as const, readOnly: true as const },
  };
  assert.equal(inboxPartitionKey(missingScope, 'ready'), 'blocked:unscoped');
  let submissions = 0;
  const blocked = new InboxController({
    client: {
      list: async () => ({ items: [item()], authoritative: true }),
      submit: async () => {
        submissions += 1;
        throw new Error('must not dispatch');
      },
    },
    recovery: createUnreadableInboxRecoveryStore(),
    now: () => NOW,
  });
  await blocked.load();
  const result = await blocked.submit({
    operationId: OP_A,
    itemId: ITEM_ID,
    expectedRevision: 1,
    action: 'approve',
    values: {},
  });
  assert.equal(result.reason, 'recovery_unavailable');
  assert.equal(submissions, 0);
  await blocked.dispose();
});

test('Inbox restart reconciles durable unknown guards with the Gateway operation ledger without dispatch', async () => {
  let items: MobileInboxItem[] = [item()];
  let submissions = 0;
  let resolution: InboxOperationResolution['state'] = 'completed';
  const client: InboxGatewayClient = {
    async list() {
      return { items: [...items], authoritative: true };
    },
    async submit(input) {
      submissions += 1;
      return {
        operationId: input.operationId,
        itemId: input.itemId,
        revision: input.expectedRevision,
        status: 'outcome_unknown',
      };
    },
    async resolveOperation(input) {
      return {
        operationId: input.operationId,
        state: resolution,
        errorCode: resolution === 'outcome_unknown' ? 'operation_outcome_unknown' : null,
      };
    },
  };
  const recovery = new MemoryInboxRecoveryStore();
  const first = new InboxController({ client, recovery, now: () => NOW });
  await first.load();
  const unknown = await first.submit({
    operationId: OP_A,
    itemId: ITEM_ID,
    expectedRevision: 1,
    action: 'approve',
    values: {},
  });
  assert.equal(unknown.reason, 'outcome_unknown');
  assert.equal(submissions, 1);
  await first.dispose();

  items = [];
  const restarted = new InboxController({ client, recovery, now: () => NOW });
  await restarted.load();
  assert.equal(submissions, 1);
  assert.equal(restarted.getState().items.length, 0);
  assert.deepEqual(recovery.read(), []);
  await restarted.dispose();

  resolution = 'outcome_unknown';
  items = [item()];
  await recovery.write([
    { itemId: ITEM_ID, operationId: OP_B, revision: 1, status: 'outcome_unknown' },
  ]);
  const locked = new InboxController({ client, recovery, now: () => NOW });
  await locked.load();
  assert.equal(locked.getState().items[0]?.status, 'outcome_unknown');
  const blocked = await locked.submit({
    operationId: '55555555-5555-4555-8555-555555555555',
    itemId: ITEM_ID,
    expectedRevision: 1,
    action: 'approve',
    values: {},
  });
  assert.equal(blocked.reason, 'item_not_open');
  assert.equal(submissions, 1);
  await locked.dispose();

  resolution = 'rejected';
  const rejected = new InboxController({ client, recovery, now: () => NOW });
  await rejected.load();
  assert.deepEqual(recovery.read(), []);
  assert.equal(rejected.getState().items[0]?.status, 'open');
  assert.equal(submissions, 1);
  await rejected.dispose();
});

test('delayed Inbox ledger reconciliation cannot erase a concurrently created unknown guard', async () => {
  const itemA = { ...item(), id: 'approval-a' };
  const itemB = { ...item(), id: 'approval-b' };
  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => {
    releaseA = resolve;
  });
  let resolveCalls = 0;
  let submissions = 0;
  const client: InboxGatewayClient = {
    async list() {
      return { items: [itemA, itemB], authoritative: true };
    },
    async submit(input) {
      submissions += 1;
      return {
        operationId: input.operationId,
        itemId: input.itemId,
        revision: input.expectedRevision,
        status: 'outcome_unknown',
      };
    },
    async resolveOperation(input) {
      resolveCalls += 1;
      if (input.operationId === OP_A && resolveCalls === 1) await gateA;
      return {
        operationId: input.operationId,
        state: input.operationId === OP_A ? 'rejected' : 'outcome_unknown',
        errorCode: input.operationId === OP_A ? 'conflict' : 'operation_outcome_unknown',
      };
    },
  };
  const recovery = new MemoryInboxRecoveryStore();
  const controller = new InboxController({ client, recovery, now: () => NOW });
  await controller.load();
  assert.equal(
    (
      await controller.submit({
        operationId: OP_A,
        itemId: itemA.id,
        expectedRevision: 1,
        action: 'approve',
        values: {},
      })
    ).reason,
    'outcome_unknown',
  );

  const refreshing = controller.refresh();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(
    (
      await controller.submit({
        operationId: OP_B,
        itemId: itemB.id,
        expectedRevision: 1,
        action: 'approve',
        values: {},
      })
    ).reason,
    'outcome_unknown',
  );
  releaseA();
  await refreshing;
  assert.deepEqual(
    recovery.read().map((guard) => guard.itemId).sort(),
    [itemA.id, itemB.id],
  );
  assert.equal(submissions, 2);

  await controller.refresh();
  assert.deepEqual(recovery.read().map((guard) => guard.itemId), [itemB.id]);
  assert.equal(submissions, 2);
  await controller.dispose();
});

test('real Inbox client exposes read-only operation.status validation without a write fallback', async () => {
  const requests: Array<{ method: string; operationId?: string }> = [];
  const source = {
    mode: 'real-ready',
    request: async (
      method: string,
      _params: Record<string, unknown>,
      options?: { readonly operationId?: string },
    ) => {
      requests.push({ method, ...(options?.operationId ? { operationId: options.operationId } : {}) });
      return {
        operationId: OP_A,
        state: 'completed',
        fingerprintMatched: true,
        safeToResendSameOperationId: false,
        resultRef: { kind: 'inbox_item', id: ITEM_ID },
      };
    },
  };
  const client = createRealInboxGatewayClient(source);
  const resolution = await client.resolveOperation?.({ operationId: OP_A });
  assert.equal(resolution?.state, 'completed');
  assert.deepEqual(requests, [{ method: 'operations.status' }]);
});
