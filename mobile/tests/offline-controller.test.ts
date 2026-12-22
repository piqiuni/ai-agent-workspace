import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReadOnlyCacheSnapshotSource } from '../src/features/cache';
import {
  createOfflineDataController,
  type OfflineDataController,
} from '../src/features/drafts';
import { copyFor } from '../src/i18n/copy';
import {
  encryptedPolicy,
  expectOfflineError,
  MemoryEncryptedStorage,
  scope,
  TestClock,
} from './offline-test-helpers';

const CACHE_LIMITS = Object.freeze({
  maxEntries: 8,
  maxBytes: 16_384,
  maxAgeMs: 60_000,
});

async function seedScope(
  controller: OfflineDataController,
  active: ReturnType<typeof scope>,
  revision: number,
): Promise<{ readCalls: number; sendCalls: number }> {
  const counters = { readCalls: 0, sendCalls: 0 };
  const source: ReadOnlyCacheSnapshotSource & { send(): void } = {
    async readSnapshot(input) {
      counters.readCalls += 1;
      assert.deepEqual(input.scope, active);
      return {
        scope: input.scope,
        entries: [
          {
            namespace: 'work',
            key: 'snapshot',
            value: { revision },
          },
        ],
      };
    },
    send() {
      counters.sendCalls += 1;
    },
  };
  await controller.resync({
    scope: active,
    authentication: {
      authenticated: true,
      gatewayId: active.gatewayId,
      userId: active.userId,
    },
    source,
  });
  return counters;
}

test('offline controller survives restart, keeps drafts manual, resyncs after auth, and clears by scope', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(1_000);
  const controller = createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
  const active = scope();
  const other = scope('gw:v1:gateway-b', 'user-b');

  const draft = await controller.saveDraft({
    scope: active,
    draftId: 'draft-controller',
    target: { kind: 'new-conversation' },
    body: 'Keep this draft local after disconnect',
  });
  const recovery = await controller.recordUnknownWrite({
    scope: active,
    operationId: 'op:407:controller',
    method: 'sessions.send',
    target: { kind: 'conversation', id: 'conversation-1' },
  });
  const beforeResync = await controller.browse(active);
  assert.equal(beforeResync.state, 'stale-cache');
  assert.equal(beforeResync.readOnly, true);
  assert.equal(beforeResync.writeAuthority, 'none');
  assert.deepEqual(beforeResync.cache, []);
  assert.deepEqual(beforeResync.drafts, [draft]);
  assert.deepEqual(beforeResync.manualRecovery, [recovery]);

  const firstSync = await seedScope(controller, active, 1);
  assert.equal(firstSync.readCalls, 1);
  assert.equal(firstSync.sendCalls, 0);

  const restarted = createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
  const offlineView = await restarted.browse(active);
  assert.equal(offlineView.state, 'stale-cache');
  assert.equal(offlineView.readOnly, true);
  assert.equal(offlineView.writeAuthority, 'none');
  assert.deepEqual(offlineView.cache[0]?.value, { revision: 1 });
  assert.deepEqual(offlineView.drafts, [draft]);
  assert.deepEqual(offlineView.manualRecovery, [recovery]);
  assert.deepEqual(
    await restarted.getDraft({ scope: active, draftId: 'draft-controller' }),
    draft,
  );
  for (const key of storage.keyList()) {
    assert.equal(
      storage.rawContainsText(key, 'Keep this draft local after disconnect'),
      false,
    );
    assert.equal(storage.rawContainsText(key, 'sessions.send'), false);
  }
  assert.equal('send' in restarted, false);
  assert.equal('replay' in restarted, false);
  assert.equal('queueWrite' in restarted, false);

  let rejectedSourceCalls = 0;
  await expectOfflineError(
    restarted.resync(null as never),
    'invalid_resync_snapshot',
  );
  await expectOfflineError(
    restarted.resync({
      scope: active,
      authentication: {
        authenticated: false as never,
        gatewayId: active.gatewayId,
        userId: active.userId,
      },
      source: {
        async readSnapshot() {
          rejectedSourceCalls += 1;
          throw new Error('must_not_run_before_authentication');
        },
      },
    }),
    'authentication_required',
  );
  assert.equal(rejectedSourceCalls, 0);

  const failed = await expectOfflineError(
    restarted.resync({
      scope: active,
      authentication: {
        authenticated: true,
        gatewayId: active.gatewayId,
        userId: active.userId,
      },
      source: {
        async readSnapshot() {
          throw new Error('private_network_detail');
        },
      },
    }),
    'resync_failed',
  );
  assert.equal(failed.message.includes('private_network_detail'), false);
  assert.deepEqual((await restarted.browse(active)).cache[0]?.value, { revision: 1 });

  const secondSync = await seedScope(restarted, active, 2);
  assert.equal(secondSync.readCalls, 1);
  assert.equal(secondSync.sendCalls, 0);
  const synced = await restarted.browse(active);
  assert.deepEqual(synced.cache[0]?.value, { revision: 2 });
  assert.deepEqual(synced.drafts, [draft]);
  assert.deepEqual(synced.manualRecovery, [recovery]);

  await seedScope(restarted, other, 9);
  const otherDraft = await restarted.saveDraft({
    scope: other,
    draftId: 'other-draft',
    target: { kind: 'new-conversation' },
    body: 'Other scope stays isolated',
  });
  const otherRecovery = await restarted.recordUnknownWrite({
    scope: other,
    operationId: 'op:407:other',
    method: 'approvals.decide',
  });
  await restarted.clearScope(active);
  const cleared = await restarted.browse(active);
  assert.deepEqual(cleared.cache, []);
  assert.deepEqual(cleared.drafts, []);
  assert.deepEqual(cleared.manualRecovery, []);
  const isolated = await restarted.browse(other);
  assert.deepEqual(isolated.cache[0]?.value, { revision: 9 });
  assert.deepEqual(isolated.drafts, [otherDraft]);
  assert.deepEqual(isolated.manualRecovery, [otherRecovery]);

  await restarted.clearAll();
  assert.equal(storage.entries.size, 0);
  assert.deepEqual((await restarted.browse(other)).cache, []);
});

test('offline clear entry attempts every store, reports failure, and is idempotently retryable', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(2_000);
  const controller = createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
  const active = scope();
  await seedScope(controller, active, 1);
  await controller.saveDraft({
    scope: active,
    draftId: 'draft-to-clear',
    target: { kind: 'new-conversation' },
    body: 'Clear me',
  });
  await controller.recordUnknownWrite({
    scope: active,
    operationId: 'op:407:clear',
    method: 'sessions.send',
  });

  storage.failNextOperation = 'remove';
  await expectOfflineError(controller.clearScope(active), 'storage_remove_failed');
  const partiallyCleared = await controller.browse(active);
  assert.equal(partiallyCleared.cache.length, 1);
  assert.deepEqual(partiallyCleared.drafts, []);
  assert.deepEqual(partiallyCleared.manualRecovery, []);

  await controller.clearScope(active);
  const cleared = await controller.browse(active);
  assert.deepEqual(cleared.cache, []);
  assert.deepEqual(cleared.drafts, []);
  assert.deepEqual(cleared.manualRecovery, []);
  assert.equal(storage.entries.size, 0);
});

test('mobile offline copy is complete in both locales and preserves no-auto-send wording', () => {
  const english = copyFor('en');
  const chinese = copyFor('zh');
  const flatten = (value: unknown, prefix = ''): string[] => {
    if (typeof value === 'string') return [prefix];
    assert.ok(value && typeof value === 'object');
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => flatten(child, prefix ? `${prefix}.${key}` : key))
      .sort();
  };
  assert.deepEqual(flatten(english), flatten(chinese));
  assert.match(english.compose.offlineNotice, /not be sent automatically/i);
  assert.match(chinese.compose.offlineNotice, /不会自动发送/);
  assert.match(english.more.clearOfflineBody, /Nothing is sent to the Gateway/i);
  assert.match(chinese.more.clearOfflineBody, /不会向网关发送/);
  assert.match(english.more.manualRecoveryHint, /Nothing is replayed automatically/i);
  assert.match(chinese.more.manualRecoveryHint, /不会自动重放/);
});
