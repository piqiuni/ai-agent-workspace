import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../src/features/connect';
import { InboxController, MemoryInboxRecoveryStore } from '../src/features/inbox/inboxController';
import {
  createRealInboxGatewayClient,
  inboxPartitionKey,
} from '../src/features/inbox/realGatewayClient';
import { loadSecureInboxRecoveryStore } from '../src/features/inbox/secureRecoveryStore';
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
  assert.match(inboxPartitionKey(revoked, 'ready'), /^ephemeral:/);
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
