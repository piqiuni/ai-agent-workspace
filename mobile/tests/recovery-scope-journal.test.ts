import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../src/features/connect';
import {
  assistantRecoveryScopeFromGatewaySource,
  assistantRecoveryScopeKey,
  clearsRecoveryCacheOnInvalidation,
  createOperationRecoveryJournal,
  dispositionForRecoveryStatus,
  operationRecoveryScopeFromGatewaySource,
  operationRecoveryScopeKey,
  projectManualRecovery,
  queryRecoveryOperationStatus,
  routeRecoveryScopeFromGatewaySource,
  routeRecoveryScopeKey,
} from '../src/features/recovery';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';

const GATEWAY = 'gw:v1:11111111-1111-4111-8111-111111111111';
const DEVICE = 'dev:v1:22222222-2222-4222-8222-222222222222';
const USER_A = `usr:v1:${'a'.repeat(64)}`;
const USER_B = `usr:v1:${'b'.repeat(64)}`;
const GRANT_A = 'c'.repeat(64);
const GRANT_B = 'd'.repeat(64);
const OP = '33333333-3333-4333-8333-333333333333';
const OP_2 = '44444444-4444-4444-8444-444444444444';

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

function readySource(input: {
  readonly gatewayId?: string;
  readonly deviceId?: string;
  readonly userScope?: string;
  readonly grant?: string;
  readonly routeKind?: 'relay' | 'ssh';
  readonly epoch?: string;
} = {}): GatewaySourceRealReady {
  const gatewayId = input.gatewayId ?? GATEWAY;
  const deviceId = input.deviceId ?? DEVICE;
  const userScope = input.userScope ?? USER_A;
  const grant = input.grant ?? GRANT_A;
  const routeKind = input.routeKind ?? 'relay';
  const epoch = input.epoch ?? 'epoch-1';
  return {
    mode: 'real-ready',
    gateway: {
      id: gatewayId,
      displayName: 'Isolated Gateway',
      keyFingerprint: 'e'.repeat(64),
    },
    deviceId,
    connection: {
      gatewayId,
      deviceId,
      connectionId: `conn-${routeKind}-${epoch}`,
      connectionEpoch: epoch,
      capabilitySetDigest: grant,
      userScope,
      protocolVersion: 1,
      gatewayVersion: '0.1.73-test',
      routeKind,
      authenticatedAt: 1,
    },
    capabilities: [],
    cacheScope: {
      kind: 'trusted-read-only',
      gatewayId,
      deviceId,
      connectionEpoch: epoch,
      userScope,
      readOnly: true,
    },
    instanceMarker: `gw-test/dev-test/conn-${routeKind}`,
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
  retained: GatewaySourceRealReady | null,
  reason: Extract<GatewaySource, { mode: 'real-not-ready' }>['reason'] = 'offline',
): GatewaySource {
  return {
    mode: 'real-not-ready',
    reason,
    error: null,
    gateway: retained?.gateway ?? null,
    deviceId: retained?.deviceId ?? DEVICE,
    capabilities: [],
    cacheScope:
      retained && reason !== 'revoked'
        ? retained.cacheScope
        : { kind: 'do-not-persist', readOnly: true },
    instanceMarker: retained?.instanceMarker ?? 'gw-test/dev-test',
    subscribeInvalidation: () => () => undefined,
  };
}

function entry(operationId = OP) {
  return {
    domain: 'model' as const,
    operationId,
    method: 'models.chat.send',
    targetId: 'chat:v1:55555555-5555-4555-8555-555555555555',
    fingerprint: 'f'.repeat(64),
    phase: 'send' as const,
    promptId: 'prompt:v1:66666666-6666-4666-8666-666666666666',
    promptOperationIds: ['77777777-7777-4777-8777-777777777777'],
    createOperationId: '88888888-8888-4888-8888-888888888888',
    chatId: 'chat:v1:55555555-5555-4555-8555-555555555555',
    attemptId: null,
    recordedAt: 1_800_000_000_000,
  };
}

test('recovery scopes stay server-derived and isolate user, device, grant, route and epoch', () => {
  const relay = readySource();
  const ssh = readySource({ routeKind: 'ssh', epoch: 'epoch-2' });
  const userB = readySource({ userScope: USER_B });
  const deviceB = readySource({ deviceId: 'dev:v1:99999999-9999-4999-8999-999999999999' });
  const grantB = readySource({ grant: GRANT_B });

  const relayAssistant = assistantRecoveryScopeFromGatewaySource(relay);
  const sshAssistant = assistantRecoveryScopeFromGatewaySource(ssh);
  const relayOperational = operationRecoveryScopeFromGatewaySource(relay);
  assert.ok(relayAssistant);
  assert.ok(relayOperational);
  assert.deepEqual(relayAssistant, sshAssistant);
  assert.equal(operationRecoveryScopeKey(relayOperational), operationRecoveryScopeKey(
    operationRecoveryScopeFromGatewaySource(ssh)!,
  ));
  assert.equal(assistantRecoveryScopeKey(relayAssistant), assistantRecoveryScopeKey(
    assistantRecoveryScopeFromGatewaySource(ssh)!,
  ));
  assert.notEqual(
    assistantRecoveryScopeKey(relayAssistant),
    assistantRecoveryScopeKey(assistantRecoveryScopeFromGatewaySource(userB)!),
  );
  assert.notEqual(
    assistantRecoveryScopeKey(relayAssistant),
    assistantRecoveryScopeKey(assistantRecoveryScopeFromGatewaySource(deviceB)!),
  );
  assert.notEqual(
    assistantRecoveryScopeKey(relayAssistant),
    assistantRecoveryScopeKey(assistantRecoveryScopeFromGatewaySource(grantB)!),
  );

  const routeA = routeRecoveryScopeFromGatewaySource(relay);
  const routeB = routeRecoveryScopeFromGatewaySource(ssh);
  assert.ok(routeA && routeB);
  assert.notEqual(routeRecoveryScopeKey(routeA), routeRecoveryScopeKey(routeB));

  const offline = notReadySource(relay);
  assert.equal(
    operationRecoveryScopeKey(operationRecoveryScopeFromGatewaySource(offline)!),
    operationRecoveryScopeKey(relayOperational),
  );
  assert.equal(operationRecoveryScopeFromGatewaySource(notReadySource(null)), null);
  assert.equal(
    operationRecoveryScopeFromGatewaySource(notReadySource(relay, 'revoked')),
    null,
  );
  assert.equal(clearsRecoveryCacheOnInvalidation('revoked'), true);
  assert.equal(clearsRecoveryCacheOnInvalidation('replaced'), true);
  assert.equal(clearsRecoveryCacheOnInvalidation('switched'), true);
  assert.equal(clearsRecoveryCacheOnInvalidation('offline'), false);
});

test('durable operation journal persists strict metadata only, promotes pending to unknown on restart, and never replays', async () => {
  const storage = memoryStorage();
  const scopeA = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const scopeB = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_B };
  const journal = createOperationRecoveryJournal(scopeA, { storage, maxEntries: 2 });

  const pending = await journal.begin(entry());
  assert.equal(pending.state, 'pending');
  const key = [...storage.values.keys()][0]!;
  const stored = storage.values.get(key)!;
  assert.match(stored, new RegExp(OP));
  assert.doesNotMatch(stored, /prompt text|model output|Bearer|sk-proj/);
  assert.equal('replay' in journal, false);
  assert.equal('send' in journal, false);

  const restarted = createOperationRecoveryJournal(scopeA, { storage, maxEntries: 2 });
  const loaded = await restarted.load();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.state, 'outcome_unknown');
  const replayAttempt = await restarted.begin(entry());
  assert.equal(replayAttempt.state, 'outcome_unknown');
  assert.equal((await restarted.load())[0]?.state, 'outcome_unknown');

  const scopeBJournal = createOperationRecoveryJournal(scopeB, { storage });
  assert.deepEqual(await scopeBJournal.load(), []);
  await scopeBJournal.begin(entry());
  assert.equal((await scopeBJournal.load())[0]?.state, 'outcome_unknown');

  await assert.rejects(
    restarted.begin({
      ...entry(OP_2),
      targetId: 'sk-proj-0123456789abcdef0123456789abcdef',
    }),
    /recovery_journal_invalid/,
  );
  await assert.rejects(
    restarted.begin({ ...entry(OP_2), fingerprint: 'not-a-digest' }),
    /recovery_journal_invalid/,
  );
  await assert.rejects(
    restarted.begin({ ...entry(OP_2), recordedAt: -1 }),
    /recovery_journal_invalid/,
  );

  const capacity = createOperationRecoveryJournal(scopeA, { storage: memoryStorage(), maxEntries: 1 });
  await capacity.begin(entry(OP));
  await assert.rejects(
    capacity.begin(entry(OP_2)),
    /recovery_journal_capacity_exceeded/,
  );

  assert.equal(await restarted.settle(OP), true);
  assert.deepEqual(await restarted.load(), []);
});

test('operation journal fails closed on corrupt JSON, unknown fields, duplicate ids and sub-scope reuse', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const journal = createOperationRecoveryJournal(scope, { storage });
  await journal.begin(entry());
  const key = [...storage.values.keys()][0]!;

  const original = JSON.parse(storage.values.get(key)!) as Record<string, unknown>;
  storage.values.set(key, JSON.stringify({ ...original, extra: true }));
  await assert.rejects(
    createOperationRecoveryJournal(scope, { storage }).load(),
    /recovery_journal_unreadable/,
  );

  const duplicate = {
    ...original,
    entries: [
      (original.entries as unknown[])[0],
      (original.entries as unknown[])[0],
    ],
  };
  storage.values.set(key, JSON.stringify(duplicate));
  await assert.rejects(
    createOperationRecoveryJournal(scope, { storage }).load(),
    /recovery_journal_unreadable/,
  );

  storage.values.set(key, '{not-json');
  await assert.rejects(
    createOperationRecoveryJournal(scope, { storage }).load(),
    /recovery_journal_unreadable/,
  );
});

test('exclusive model journal begin is atomic across journal instances and rejects a second operation', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const first = createOperationRecoveryJournal(scope, { storage });
  const second = createOperationRecoveryJournal(scope, { storage });
  await first.begin(entry(OP), { exclusiveDomain: 'model' });
  await assert.rejects(
    second.begin(entry(OP_2), { exclusiveDomain: 'model' }),
    /recovery_journal_conflict/,
  );
  await assert.rejects(
    second.begin(entry(OP), { exclusiveDomain: 'model' }),
    /recovery_journal_conflict/,
  );
  assert.equal((await first.load())[0]?.state, 'outcome_unknown');
});

test('journal update rejects expected-phase drift and outcome_unknown records', async () => {
  const journal = createOperationRecoveryJournal(
    { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A },
    { storage: memoryStorage() },
  );
  await journal.begin(entry(OP));
  const attemptId = 'attempt:v1:99999999-9999-4999-8999-999999999999';
  const updated = await journal.update(
    { ...entry(OP), attemptId },
    { expectedPhase: 'send' },
  );
  assert.equal(updated.attemptId, attemptId);
  await assert.rejects(
    journal.update({ ...entry(OP), attemptId }, { expectedPhase: 'prompt' }),
    /recovery_journal_superseded/,
  );
  await assert.rejects(
    journal.update({ ...entry(OP), phase: 'prompt' }, { expectedPhase: 'send' }),
    /recovery_journal_superseded/,
  );
  assert.equal(await journal.markOutcomeUnknown(OP), true);
  await assert.rejects(
    journal.update({ ...entry(OP), attemptId }, { expectedPhase: 'send' }),
    /recovery_journal_superseded/,
  );
  assert.equal((await journal.load())[0]?.state, 'outcome_unknown');
});

test('operation status helpers keep lost receipts conservative and expose only a manual check action', async () => {
  assert.equal(dispositionForRecoveryStatus('accepted'), 'known_success');
  assert.equal(dispositionForRecoveryStatus('completed'), 'known_success');
  assert.equal(dispositionForRecoveryStatus('rejected'), 'known_noop');
  assert.equal(dispositionForRecoveryStatus('in_progress'), 'in_progress');
  assert.equal(dispositionForRecoveryStatus('outcome_unknown'), 'manual_required');
  assert.equal(dispositionForRecoveryStatus('unavailable'), 'manual_required');

  const accepted = await queryRecoveryOperationStatus(
    {
      resolveOperation: async ({ operationId }) => ({
        operationId,
        state: 'accepted',
        errorCode: null,
      }),
    },
    OP,
  );
  assert.equal(accepted.state, 'accepted');
  assert.deepEqual(projectManualRecovery(OP, 'in_progress'), {
    operationId: OP,
    state: 'outcome_unknown',
    safeToResendSameOperationId: false,
    requiresUserInitiatedNewOperation: true,
    autoReplay: false,
    action: 'wait',
  });
  assert.equal(projectManualRecovery(OP, 'outcome_unknown').action, 'check_status');

  const mismatched = await queryRecoveryOperationStatus(
    {
      resolveOperation: async () => ({
        operationId: OP_2,
        state: 'accepted',
        errorCode: null,
      }),
    },
    OP,
  );
  assert.equal(mismatched.state, 'unavailable');

  const timedOut = await queryRecoveryOperationStatus(
    {
      resolveOperation: () => new Promise(() => undefined),
    },
    OP,
    5,
  );
  assert.equal(timedOut.state, 'unavailable');
});
