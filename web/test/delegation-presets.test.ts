import assert from 'node:assert/strict';
import test from 'node:test';

import type { KeyValueStore } from '../src/lib/desktop';
import {
  MAX_DELEGATION_PRESETS,
  parseDelegationPresetState,
  presetStepRounds,
  saveDelegationPreset,
  serializeDelegationPresetState,
  validatePresetSteps,
  type DelegationPresetStep,
} from '../src/lib/delegationPresets/model';
import {
  delegationPresetStorageKey,
  loadDelegationPresetState,
  removeDelegationPresetForUser,
  saveDelegationPresetForUser,
} from '../src/lib/delegationPresets/store';

function memoryStore(initial: Record<string, string> = {}): KeyValueStore {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.get(key) ?? null;
    },
    setItem(key, value) {
      values.set(key, value);
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

function step(
  index: number,
  dependsOnStepIds: string[] = [],
  providerId: 'codex' | 'agy' | 'claude-code' = 'codex',
): DelegationPresetStep {
  return {
    stepId: `step-${index}`,
    target: {
      hostId: `host-${index % 2 + 1}`,
      workspaceId: `workspace-${index % 2 + 1}`,
      providerId,
    },
    taskText: index % 2 === 0 ? `Plan task ${index}` : `Verify task ${index}\n@file`,
    permission: 'readonly',
    dependsOnStepIds,
  };
}

test('named presets persist exact step targets, text and dependencies with revisions', () => {
  const storage = memoryStore();
  const steps = [step(1), step(3, ['step-1'], 'claude-code'), step(4, ['step-3'])];
  const first = saveDelegationPresetForUser(
    'user-a',
    { title: 'Release verification', steps },
    storage,
  );
  assert.equal(first.ok, true);
  assert.equal(first.preset?.revision, 1);
  assert.equal(first.preset?.steps[1].taskText, 'Verify task 3\n@file');
  assert.equal(presetStepRounds(first.preset!.steps), 3);

  const loaded = loadDelegationPresetState('user-a', storage);
  assert.equal(loaded.presets[0].title, 'Release verification');
  assert.deepEqual(loaded.presets[0].steps[1].dependsOnStepIds, ['step-1']);

  const edited = saveDelegationPresetForUser(
    'user-a',
    { id: first.preset!.id, title: 'Release verification v2', steps },
    storage,
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.preset?.id, first.preset?.id);
  assert.equal(edited.preset?.revision, 2);
  assert.equal(edited.preset?.createdAt, first.preset?.createdAt);
  assert.equal(loadDelegationPresetState('user-a', storage).presets.length, 1);
  assert.equal(removeDelegationPresetForUser('user-a', first.preset!.id, storage).ok, true);
  assert.equal(loadDelegationPresetState('user-a', storage).presets.length, 0);
});

test('cycles, unknown dependencies, duplicate IDs and invalid step fields fail closed', () => {
  const storage = memoryStore();
  const cycle = [step(1, ['step-2']), step(2, ['step-1'])];
  assert.equal(validatePresetSteps(cycle), 'dependency_cycle');
  assert.equal(
    saveDelegationPresetForUser('user-a', { title: 'Cycle', steps: cycle }, storage).code,
    'dependency_cycle',
  );
  assert.equal(
    saveDelegationPresetForUser(
      'user-a',
      { title: 'Unknown', steps: [step(1, ['missing']), step(2)] },
      storage,
    ).code,
    'unknown_dependency',
  );
  assert.equal(
    saveDelegationPresetForUser(
      'user-a',
      { title: 'Duplicate', steps: [step(1), step(1)] },
      storage,
    ).code,
    'duplicate_step',
  );
  const deep = [step(1), step(2, ['step-1']), step(3, ['step-2']), step(4, ['step-3'])];
  assert.equal(validatePresetSteps(deep), 'round_limit');
  assert.equal(
    saveDelegationPresetForUser('user-a', { title: 'Too deep', steps: deep }, storage).code,
    'round_limit',
  );
  assert.equal(loadDelegationPresetState('user-a', storage).presets.length, 0);

  const invalidTarget = step(1);
  invalidTarget.target.workspaceId = '';
  assert.equal(
    saveDelegationPresetForUser(
      'user-a',
      { title: 'Invalid target', steps: [invalidTarget, step(2)] },
      storage,
    ).code,
    'invalid_step',
  );
  const invalidPermission = step(1);
  invalidPermission.permission = 'admin' as never;
  assert.equal(
    saveDelegationPresetForUser(
      'user-a',
      { title: 'Invalid permission', steps: [invalidPermission, step(2)] },
      storage,
    ).code,
    'invalid_step',
  );
});

test('preset library isolates users, bounds count, rejects corruption and surfaces storage failure', () => {
  const storage = memoryStore();
  let last = loadDelegationPresetState('user-a', storage);
  for (let index = 0; index < MAX_DELEGATION_PRESETS; index++) {
    const result = saveDelegationPreset(last, {
      title: `Preset ${index}`,
      steps: [step(1), step(2, ['step-1'])],
    }, 10 + index);
    assert.equal(result.ok, true);
    last = result.state;
  }
  assert.equal(
    saveDelegationPreset(last, { title: 'Overflow', steps: [step(1), step(2)] }, 100).code,
    'preset_limit',
  );
  assert.equal(
    saveDelegationPresetForUser('user-a', {
      title: 'Valid',
      steps: [step(1), step(2)],
    }, storage).ok,
    true,
  );
  assert.equal(loadDelegationPresetState('user-b', storage).presets.length, 0);
  assert.notEqual(delegationPresetStorageKey('a/b'), delegationPresetStorageKey('a?b'));

  const rawKey = delegationPresetStorageKey('user-a');
  storage.setItem(rawKey, '{broken');
  assert.deepEqual(loadDelegationPresetState('user-a', storage).presets, []);

  const failing = memoryStore();
  failing.setItem = () => {
    throw new Error('quota');
  };
  const failed = saveDelegationPresetForUser(
    'user-a',
    { title: 'Store failure', steps: [step(1), step(2)] },
    failing,
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'storage_failure');
});

test('serialization enforces a byte ceiling and rejects cross-user payloads', () => {
  const hugeText = 'x'.repeat(8_000);
  const hugeSteps = Array.from({ length: 20 }, (_, index) => ({
    ...step(index + 1),
    taskText: `${index}:${hugeText}`,
  }));
  let state = loadDelegationPresetState('user-a', memoryStore());
  for (let index = 0; index < 20; index++) {
    const result = saveDelegationPreset(state, {
      title: `Huge ${index}`,
      steps: hugeSteps,
    });
    if (!result.ok) {
      assert.equal(result.code, 'byte_limit');
      return;
    }
    state = result.state;
  }
  assert.fail('byte ceiling was not reached');
});

test('state parsing rejects malformed identities and keeps local namespace authoritative', () => {
  const storage = memoryStore();
  const result = saveDelegationPresetForUser(
    'user-a',
    { title: 'Mine', steps: [step(1), step(2)] },
    storage,
  );
  const raw = storage.getItem(delegationPresetStorageKey('user-a'))!;
  assert.equal(parseDelegationPresetState(raw, 'user-b').presets.length, 0);
  assert.equal(parseDelegationPresetState('{bad', 'user-a').presets.length, 0);
  assert.equal(serializeDelegationPresetState({ ...result.state, userId: '' }), null);
});
