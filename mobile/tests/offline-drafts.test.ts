import assert from 'node:assert/strict';
import test from 'node:test';
import {
  OfflineReadModelCache,
  ReadOnlyCacheReconnectCoordinator,
} from '../src/features/cache';
import {
  DEFAULT_DRAFT_LIMITS,
  ManualRecoveryStore,
  OfflineDraftStore,
} from '../src/features/drafts';
import {
  encryptedPolicy,
  expectOfflineError,
  memoryPolicy,
  MemoryEncryptedStorage,
  scope,
  TestClock,
  assertOfflineThrow,
} from './offline-test-helpers';

const DRAFT_LIMITS = Object.freeze({
  maxDraftsPerScope: 4,
  maxBytesPerScope: 16_384,
  maxBodyChars: 2_000,
  maxAttachmentIds: 4,
});

test('draft store persists encrypted drafts by gateway and user without queued-write fields', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(500);
  const store = new OfflineDraftStore({
    policy: encryptedPolicy(storage),
    clock,
    limits: DRAFT_LIMITS,
  });
  const active = scope();
  const saved = await store.saveDraft({
    scope: active,
    draftId: 'draft-1',
    target: { kind: 'session-reply', id: 'session-1' },
    body: 'Hello from offline mode. Docs: https://example.com/guide',
    attachmentIds: ['att:v1:abc123'],
  });

  assert.equal(saved.schema, 'sovrel-mobile-offline-draft-v1');
  assert.equal(saved.revision, 1);
  assert.equal(saved.createdAt, 500);
  assert.equal(saved.updatedAt, 500);
  for (const forbidden of [
    'queued',
    'pending',
    'queuedWrite',
    'autoSend',
    'sendOnReconnect',
    'operationId',
  ]) {
    assert.equal(forbidden in saved, false);
  }

  const storageKey = storage.keyList()[0]!;
  assert.equal(storage.rawContainsText(storageKey, 'Hello from offline mode'), false);
  assert.equal(storage.rawContainsText(storageKey, 'att:v1:abc123'), false);
  const rawPartition = storage.readJson(storageKey);
  const rawDrafts = rawPartition.drafts as Array<Record<string, unknown>>;
  assert.equal(rawDrafts.length, 1);
  assert.deepEqual(Object.keys(rawDrafts[0]!).sort(), [
    'attachmentIds',
    'body',
    'createdAt',
    'draftId',
    'gatewayId',
    'revision',
    'schema',
    'target',
    'updatedAt',
    'userId',
  ]);
  const persisted = JSON.stringify(rawPartition);
  for (const forbidden of ['queued', 'pending', 'autoSend', 'sendOnReconnect', 'operationId']) {
    assert.equal(persisted.includes(`"${forbidden}"`), false);
  }

  const restarted = new OfflineDraftStore({
    policy: encryptedPolicy(storage),
    clock,
    limits: DRAFT_LIMITS,
  });
  assert.deepEqual(
    await restarted.getDraft({ scope: active, draftId: 'draft-1' }),
    saved,
  );
  assert.equal(
    await restarted.getDraft({ scope: scope('gw:v1:gateway-b', 'user-a'), draftId: 'draft-1' }),
    null,
  );

  clock.current = 600;
  const updated = await restarted.saveDraft({
    scope: active,
    draftId: 'draft-1',
    target: { kind: 'session-reply', id: 'session-1' },
    body: 'Updated offline draft',
    attachmentIds: ['att:v1:abc123'],
  });
  assert.equal(updated.revision, 2);
  assert.equal(updated.createdAt, 500);
  assert.equal(updated.updatedAt, 600);
  assert.equal('send' in restarted, false);

  await restarted.clearScope(active);
  assert.equal(
    await restarted.getDraft({ scope: active, draftId: 'draft-1' }),
    null,
  );
  const other = scope('gw:v1:gateway-b', 'user-a');
  await restarted.saveDraft({
    scope: other,
    draftId: 'draft-other',
    target: { kind: 'new-conversation' },
    body: 'Other scope',
  });
  await restarted.clearAll();
  assert.deepEqual(await restarted.listDrafts(other), []);
});

test('draft store rejects secrets, raw absolute paths, queued flags, and unknown schemas', async () => {
  const storage = new MemoryEncryptedStorage();
  const store = new OfflineDraftStore({
    policy: encryptedPolicy(storage),
    clock: new TestClock(700),
    limits: DRAFT_LIMITS,
  });
  const active = scope();

  const secretError = await expectOfflineError(
    store.saveDraft({
      scope: active,
      draftId: 'secret-draft',
      target: { kind: 'session-reply', id: 'session-1' },
      body: 'Use sk-proj-0123456789abcdef for the request',
    }),
    'secret_value',
  );
  assert.equal(secretError.message.includes('sk-proj-0123456789abcdef'), false);
  await expectOfflineError(
    store.saveDraft({
      scope: active,
      draftId: 'path-draft',
      target: { kind: 'session-reply', id: 'session-1' },
      body: 'Read /home/alice/project/private.txt',
    }),
    'absolute_path',
  );
  await expectOfflineError(
    store.saveDraft({
      scope: active,
      draftId: 'queued-draft',
      target: { kind: 'session-reply', id: 'session-1' },
      body: 'Safe body',
      queued: true,
    } as never),
    'unknown_field',
  );
  assert.equal(storage.entries.size, 0);

  await store.saveDraft({
    scope: active,
    draftId: 'draft-1',
    target: { kind: 'session-reply', id: 'session-1' },
    body: 'Safe manual draft',
  });
  const storageKey = storage.keyList()[0]!;
  const original = JSON.parse(
    JSON.stringify(storage.readJson(storageKey)),
  ) as Record<string, unknown>;
  const tampered = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
  const rawDraft = (tampered.drafts as Array<Record<string, unknown>>)[0]!;
  rawDraft.queued = true;
  storage.writeJson(storageKey, tampered);
  await expectOfflineError(
    store.getDraft({ scope: active, draftId: 'draft-1' }),
    'unknown_field',
  );

  const unknownSchema = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
  (unknownSchema.drafts as Array<Record<string, unknown>>)[0]!.schema = 'draft-v999';
  storage.writeJson(storageKey, unknownSchema);
  await expectOfflineError(
    store.listDrafts(active),
    'unknown_schema',
  );
});

test('draft and manual-recovery policies are explicit and memory-only stores do not survive restart', async () => {
  const active = scope();
  const clock = new TestClock(800);
  const memoryDraftStore = new OfflineDraftStore({
    policy: memoryPolicy(),
    clock,
    limits: DRAFT_LIMITS,
  });
  await memoryDraftStore.saveDraft({
    scope: active,
    draftId: 'volatile-draft',
    target: { kind: 'new-conversation' },
    body: 'Volatile only',
  });
  const nextDraftStore = new OfflineDraftStore({
    policy: memoryPolicy(),
    clock,
    limits: DRAFT_LIMITS,
  });
  assert.equal(
    await nextDraftStore.getDraft({ scope: active, draftId: 'volatile-draft' }),
    null,
  );

  const memoryRecoveryStore = new ManualRecoveryStore({
    policy: memoryPolicy(),
    clock,
  });
  await memoryRecoveryStore.recordUnknownWrite({
    scope: active,
    operationId: 'op:volatile',
    method: 'sessions.send',
    target: { kind: 'conversation', id: 'conversation-1' },
  });
  const nextRecoveryStore = new ManualRecoveryStore({
    policy: memoryPolicy(),
    clock,
  });
  assert.deepEqual(await nextRecoveryStore.listManualRecovery(active), []);

  assertOfflineThrow(
    () =>
      new OfflineDraftStore({
        policy: {
          mode: 'encrypted-at-rest',
          storage: {
            protection: 'unencrypted',
            read: async () => null,
            write: async () => undefined,
            remove: async () => undefined,
            listKeys: async () => [],
          },
        } as never,
        clock,
      }),
    'encryption_required',
  );
  assertOfflineThrow(
    () =>
      new ManualRecoveryStore({
        policy: {
          mode: 'encrypted-at-rest',
          storage: {
            protection: 'unencrypted',
            read: async () => null,
            write: async () => undefined,
            remove: async () => undefined,
            listKeys: async () => [],
          },
        } as never,
        clock,
      }),
    'encryption_required',
  );
});

test('unknown writes persist an explicit manual recovery record and survive read-only reconnect without replay', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(900);
  const recovery = new ManualRecoveryStore({
    policy: encryptedPolicy(storage),
    clock,
  });
  const active = scope();
  const record = await recovery.recordUnknownWrite({
    scope: active,
    operationId: 'op:407:1',
    method: 'sessions.send',
    target: { kind: 'conversation', id: 'conversation-1' },
  });

  assert.equal(record.state, 'manual_recovery_required');
  assert.equal(record.safeToResendSameOperationId, false);
  assert.equal(record.requiresUserInitiatedNewOperation, true);
  assert.deepEqual(record.manualRecovery, {
    required: true,
    kind: 'inspect_and_start_new_operation',
    autoReplay: false,
  });
  assert.equal(record.recordedAt, 900);

  const recoveryKey = storage
    .keyList()
    .find((key) => key.startsWith('sovrel.mobile.manual-recovery.v1:'))!;
  const raw = storage.readJson(recoveryKey);
  assert.deepEqual(Object.keys(raw).sort(), [
    'gatewayId',
    'records',
    'schema',
    'userId',
  ]);
  const rawRecord = (raw.records as Array<Record<string, unknown>>)[0]!;
  assert.equal('params' in rawRecord, false);
  assert.equal('prompt' in rawRecord, false);
  assert.equal('body' in rawRecord, false);
  assert.equal('queued' in rawRecord, false);

  assert.deepEqual(
    await recovery.recordUnknownWrite({
      scope: active,
      operationId: 'op:407:1',
      method: 'sessions.send',
      target: { kind: 'conversation', id: 'conversation-1' },
    }),
    record,
  );
  await expectOfflineError(
    recovery.recordUnknownWrite({
      scope: active,
      operationId: 'op:407:1',
      method: 'approvals.decide',
      target: { kind: 'conversation', id: 'conversation-1' },
    }),
    'recovery_conflict',
  );

  const restarted = new ManualRecoveryStore({
    policy: encryptedPolicy(storage),
    clock,
  });
  assert.deepEqual(await restarted.listManualRecovery(active), [record]);
  assert.deepEqual(
    await restarted.listManualRecovery(scope('gw:v1:gateway-b', 'user-a')),
    [],
  );
  assert.equal('send' in restarted, false);
  assert.equal('replay' in restarted, false);

  const draftStore = new OfflineDraftStore({
    policy: encryptedPolicy(storage),
    clock,
    limits: DRAFT_LIMITS,
  });
  const draft = await draftStore.saveDraft({
    scope: active,
    draftId: 'draft-after-unknown',
    target: { kind: 'new-conversation' },
    body: 'Wait for explicit user action',
  });
  const cache = new OfflineReadModelCache({
    policy: encryptedPolicy(storage),
    clock,
    limits: { maxEntries: 4, maxBytes: 16_384, maxAgeMs: 60_000 },
  });
  await cache.putReadModel({
    scope: active,
    namespace: 'work',
    key: 'snapshot',
    value: { revision: 1 },
  });
  const coordinator = new ReadOnlyCacheReconnectCoordinator(cache);
  let sendCalls = 0;
  const source = {
    async readSnapshot() {
      return {
        scope: active,
        entries: [{ namespace: 'work', key: 'snapshot', value: { revision: 2 } }],
      };
    },
    send: () => {
      sendCalls += 1;
    },
  };
  const resynced = await coordinator.resync({
    scope: active,
    authentication: {
      authenticated: true,
      gatewayId: active.gatewayId,
      userId: active.userId,
    },
    source,
  });
  assert.equal(resynced.writeAuthority, 'none');
  assert.equal(sendCalls, 0);
  assert.deepEqual(await restarted.listManualRecovery(active), [record]);
  assert.deepEqual(
    await draftStore.getDraft({ scope: active, draftId: draft.draftId }),
    draft,
  );

  await restarted.clearScope(active);
  assert.deepEqual(await restarted.listManualRecovery(active), []);
});

test('draft defaults remain finite and deterministic', () => {
  assert.ok(DEFAULT_DRAFT_LIMITS.maxDraftsPerScope > 0);
  assert.ok(DEFAULT_DRAFT_LIMITS.maxBytesPerScope > 0);
  assert.ok(DEFAULT_DRAFT_LIMITS.maxBodyChars > 0);
  assert.ok(DEFAULT_DRAFT_LIMITS.maxAttachmentIds >= 0);
});

test('draft bounds evict deterministically, serialize concurrent saves, and persist trimming after limit changes', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(100);
  const limits = {
    maxDraftsPerScope: 2,
    maxBytesPerScope: 4_096,
    maxBodyChars: 80,
    maxAttachmentIds: 1,
  };
  const store = new OfflineDraftStore({
    policy: encryptedPolicy(storage),
    clock,
    limits,
  });
  const active = scope();
  await store.saveDraft({
    scope: active,
    draftId: 'oldest',
    target: { kind: 'new-conversation' },
    body: 'old',
  });
  clock.current = 200;
  await Promise.all([
    store.saveDraft({
      scope: active,
      draftId: 'parallel-a',
      target: { kind: 'new-conversation' },
      body: 'a',
    }),
    store.saveDraft({
      scope: active,
      draftId: 'parallel-b',
      target: { kind: 'new-conversation' },
      body: 'b',
    }),
  ]);
  assert.deepEqual(
    (await store.listDrafts(active)).map((draft) => draft.draftId),
    ['parallel-a', 'parallel-b'],
  );
  assert.equal(
    await store.getDraft({ scope: active, draftId: 'oldest' }),
    null,
  );

  await expectOfflineError(
    store.saveDraft({
      scope: active,
      draftId: 'too-long',
      target: { kind: 'new-conversation' },
      body: 'x'.repeat(81),
    }),
    'value_too_large',
  );
  await expectOfflineError(
    store.saveDraft({
      scope: active,
      draftId: 'too-many-attachments',
      target: { kind: 'new-conversation' },
      body: 'safe',
      attachmentIds: ['att:1', 'att:2'],
    }),
    'invalid_value',
  );

  const tight = new OfflineDraftStore({
    policy: encryptedPolicy(storage),
    clock: new TestClock(300),
    limits: {
      maxDraftsPerScope: 1,
      maxBytesPerScope: 4_096,
      maxBodyChars: 80,
      maxAttachmentIds: 1,
    },
  });
  assert.deepEqual(
    (await tight.listDrafts(active)).map((draft) => draft.draftId),
    ['parallel-b'],
  );
  const persisted = storage.readJson(storage.keyList()[0]!) as {
    drafts: Array<{ draftId: string }>;
  };
  assert.deepEqual(
    persisted.drafts.map((draft) => draft.draftId),
    ['parallel-b'],
  );

  const byteStore = new OfflineDraftStore({
    policy: memoryPolicy(),
    clock: new TestClock(400),
    limits: {
      maxDraftsPerScope: 10,
      maxBytesPerScope: 160,
      maxBodyChars: 200,
      maxAttachmentIds: 1,
    },
  });
  await expectOfflineError(
    byteStore.saveDraft({
      scope: active,
      draftId: 'over-byte-budget',
      target: { kind: 'new-conversation' },
      body: 'y'.repeat(160),
    }),
    'entry_too_large',
  );
});

test('manual recovery capacity is finite and clearing removes only the requested encrypted scope', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(500);
  const recovery = new ManualRecoveryStore({
    policy: encryptedPolicy(storage),
    clock,
    maxRecordsPerScope: 2,
  });
  const first = scope('gw:v1:gateway-a', 'user-a');
  const second = scope('gw:v1:gateway-a', 'user-b');
  await recovery.recordUnknownWrite({
    scope: first,
    operationId: 'op:1',
    method: 'sessions.send',
  });
  await recovery.recordUnknownWrite({
    scope: first,
    operationId: 'op:2',
    method: 'approvals.decide',
  });
  await expectOfflineError(
    recovery.recordUnknownWrite({
      scope: first,
      operationId: 'op:3',
      method: 'models.chat',
    }),
    'recovery_capacity_exceeded',
  );
  await recovery.recordUnknownWrite({
    scope: second,
    operationId: 'op:1',
    method: 'sessions.send',
  });
  const firstKey = storage.keyList().find((key) => key.includes('user-a'))!;
  assert.equal(storage.rawContainsText(firstKey, 'sessions.send'), false);

  await recovery.clearScope(first);
  assert.deepEqual(await recovery.listManualRecovery(first), []);
  assert.equal((await recovery.listManualRecovery(second)).length, 1);
  await recovery.clearAll();
  assert.equal(storage.entries.size, 0);
});
