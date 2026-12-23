import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOfflineDataController,
  type OfflineDataController,
} from '../src/features/drafts';
import { buildRunsScreenModel } from '../src/features/runs/runsScreenModel';
import {
  parseRunsCacheValue,
  RUNS_CACHE_KEY,
  RUNS_CACHE_NAMESPACE,
  runsCacheTombstone,
  runsStateFromCachedSnapshot,
  serializeRunsCache,
} from '../src/features/runs/runsCache';
import { INITIAL_RUNS_STATE } from '../src/features/runs/types';
import { parseRunsSnapshot } from '../src/features/runs/validation';
import {
  encryptedPolicy,
  MemoryEncryptedStorage,
  scope,
  TestClock,
} from './offline-test-helpers';
import { snapshot, task } from './runs-test-fixtures';

const CACHE_LIMITS = Object.freeze({
  maxEntries: 20,
  maxBytes: 200_000,
  maxAgeMs: 60_000,
});

function controller(
  storage: MemoryEncryptedStorage,
  clock: TestClock,
): OfflineDataController {
  return createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: CACHE_LIMITS,
  });
}

test('runs cache survives controller recreation, stays scoped, and restores suspended read-only state', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(1_000);
  const active = scope();
  const other = scope('gw:v1:gateway-b', 'user-a');
  const original = controller(storage, clock);
  const parsed = parseRunsSnapshot(snapshot({ tasks: [task({ title: 'Cached route task' })] }));
  assert.ok(parsed);
  await original.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: RUNS_CACHE_KEY,
    value: serializeRunsCache(parsed),
  });

  const restarted = controller(storage, clock);
  const cached = await restarted.getReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: RUNS_CACHE_KEY,
  });
  assert.ok(cached);
  const restored = parseRunsCacheValue(cached.value);
  assert.ok(restored);
  assert.equal(restored.tasks[0]?.title, 'Cached route task');
  assert.equal(
    await restarted.getReadModel(other, {
      namespace: RUNS_CACHE_NAMESPACE,
      key: RUNS_CACHE_KEY,
    }),
    null,
    'another Gateway/user partition cannot read the cached runs',
  );

  const state = runsStateFromCachedSnapshot(restored, null, cached.updatedAt);
  assert.equal(state.cached, true);
  assert.equal(state.phase, 'offline');
  const model = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'suspended',
      errorCode: 'not-ready',
      previousIdentity: null,
    },
    state,
  );
  assert.equal(model.phase, 'ready');
  assert.equal(model.cached, true);
  assert.equal(model.sourceReason, 'suspended');

  const noCache = buildRunsScreenModel(
    {
      state: 'not-ready',
      reason: 'suspended',
      errorCode: 'not-ready',
      previousIdentity: null,
    },
    INITIAL_RUNS_STATE,
  );
  assert.equal(noCache.phase, 'offline');
});

test('a revocation tombstone replaces cached runs without touching drafts', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(2_000);
  const active = scope();
  const shared = controller(storage, clock);
  const parsed = parseRunsSnapshot(snapshot());
  assert.ok(parsed);
  await shared.saveDraft({
    scope: active,
    draftId: 'draft-1',
    target: { kind: 'compose.draft', id: 'target-1' },
    body: 'Keep the manual draft',
    attachmentIds: [],
  });
  await shared.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: RUNS_CACHE_KEY,
    value: serializeRunsCache(parsed),
  });
  clock.current = 2_100;
  await shared.putReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: RUNS_CACHE_KEY,
    value: runsCacheTombstone(),
  });

  const restarted = controller(storage, clock);
  const entry = await restarted.getReadModel(active, {
    namespace: RUNS_CACHE_NAMESPACE,
    key: RUNS_CACHE_KEY,
  });
  assert.ok(entry);
  assert.equal(parseRunsCacheValue(entry.value), null);
  const draft = await restarted.getDraft({ scope: active, draftId: 'draft-1' });
  assert.equal(draft?.body, 'Keep the manual draft');
});
