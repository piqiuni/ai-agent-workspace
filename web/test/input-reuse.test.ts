import assert from 'node:assert/strict';
import test from 'node:test';

import type { KeyValueStore } from '../src/lib/desktop';
import {
  RECENT_INPUT_TTL_MS,
  MAX_INPUT_CHARS,
  MAX_SAVED_INPUTS,
  emptyInputReuseState,
  inputReuseId,
  parseInputReuseState,
  recordSuccessfulInput,
  saveInputTemplate,
  serializeInputReuseState,
  setInputReuseHistoryEnabled,
  visibleRecentInputs,
  visibleSavedInputs,
} from '../src/lib/inputReuse/model';
import {
  clearRecentInputHistory,
  editNamedInputTemplate,
  inputReuseStorageKey,
  loadInputReuseState,
  recordDeliveredInputForUser,
  recordSuccessfulInputForUser,
  removeInputForUser,
  saveNamedInputTemplate,
  setInputReuseHistory,
  toggleNamedInputPin,
} from '../src/lib/inputReuse/store';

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

test('history is off by default and an explicit delivery records exact plain text', () => {
  const now = Date.now();
  const storage = memoryStore();
  assert.equal(recordSuccessfulInputForUser('user-a', 'first prompt', storage, now), false);
  assert.equal(loadInputReuseState('user-a', storage, now).historyEnabled, false);

  setInputReuseHistory('user-a', true, storage);
  const original = 'line one\nline two / @mention';
  assert.equal(recordSuccessfulInputForUser('user-a', original, storage, now), true);
  assert.equal(recordSuccessfulInputForUser('user-a', original, storage, now + 10), true);
  const state = loadInputReuseState('user-a', storage, now + 10);
  assert.equal(state.historyEnabled, true);
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].text, original);
  assert.equal(state.entries[0].lastUsedAt, now + 10);
  assert.deepEqual(visibleRecentInputs(state, '', now + 10), state.entries);

  const disabled = setInputReuseHistory('user-a', false, storage).state;
  assert.equal(disabled.historyEnabled, false);
  assert.deepEqual(disabled.entries, []);
  assert.equal(recordSuccessfulInputForUser('user-a', 'ignored', storage, now + 20), false);
});

test('recent inputs are bounded, deduplicated, searchable and expire after thirty days', () => {
  const now = Date.now();
  const storage = memoryStore();
  setInputReuseHistory('user-a', true, storage);
  for (let index = 0; index < 51; index++) {
    recordSuccessfulInputForUser('user-a', `prompt-${index}`, storage, now + index);
  }
  const state = loadInputReuseState('user-a', storage, now + 51);
  const recent = visibleRecentInputs(state, '', now + 51);
  assert.equal(recent.length, 50);
  assert.equal(recent[0].text, 'prompt-50');
  assert.equal(recent.at(-1)?.text, 'prompt-1');
  assert.deepEqual(visibleRecentInputs(state, 'prompt-4', now + 51).map((entry) => entry.text), [
    'prompt-49',
    'prompt-48',
    'prompt-47',
    'prompt-46',
    'prompt-45',
    'prompt-44',
    'prompt-43',
    'prompt-42',
    'prompt-41',
    'prompt-40',
    'prompt-4',
  ]);

  const expired = loadInputReuseState('user-a', storage, now + RECENT_INPUT_TTL_MS + 52);
  assert.deepEqual(expired.entries, []);
});

test('saved templates survive history disable and support naming, editing, pinning and deletion', () => {
  const storage = memoryStore();
  const first = saveNamedInputTemplate('user-a', 'first template', 'First', storage);
  assert.equal(first.ok, true);
  setInputReuseHistory('user-a', true, storage);
  recordSuccessfulInputForUser('user-a', 'first template', storage, Date.now());
  const disabled = setInputReuseHistory('user-a', false, storage).state;
  assert.equal(disabled.entries.length, 1);
  assert.equal(disabled.entries[0].favorite, true);

  const second = saveNamedInputTemplate('user-a', 'second template', 'Second', storage);
  assert.equal(second.ok, true);
  const secondEntry = second.state.entries.find((entry) => entry.title === 'Second')!;
  toggleNamedInputPin('user-a', secondEntry.id, storage);
  assert.equal(visibleSavedInputs(loadInputReuseState('user-a', storage))[0].title, 'Second');

  const edited = editNamedInputTemplate(
    'user-a',
    secondEntry.id,
    'edited template',
    'Edited',
    storage,
  );
  assert.equal(edited.ok, true);
  assert.equal(edited.state.entries.find((entry) => entry.favorite)?.pinned, true);
  assert.equal(removeInputForUser('user-a', first.state.entries[0].id, storage).state.entries.length, 1);
  assert.equal(clearRecentInputHistory('user-a', storage).state.entries.length, 1);
});

test('saved templates reject silent overflow and oversized state', () => {
  const storage = memoryStore();
  let last = emptyInputReuseState('user-a');
  for (let index = 0; index < MAX_SAVED_INPUTS; index++) {
    const result = saveInputTemplate(last, `template-${index}`, `Template ${index}`, 10 + index);
    assert.equal(result.ok, true);
    last = result.state;
  }
  const overflow = saveInputTemplate(last, 'template-overflow', 'Overflow', 200);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'template_limit');

  const big = saveInputTemplate(
    emptyInputReuseState('user-b'),
    'x'.repeat(MAX_INPUT_CHARS),
    'Big',
  );
  assert.equal(big.ok, true);
  let wide = emptyInputReuseState('user-c');
  let bytesError = '';
  for (let index = 0; index < 40; index++) {
    const result = saveInputTemplate(
      wide,
      `${index}:${'😀'.repeat(15_990)}`,
      `Wide ${index}`,
      index + 1,
    );
    if (!result.ok) {
      bytesError = result.code ?? '';
      break;
    }
    wide = result.state;
  }
  assert.equal(bytesError, 'byte_limit');
});

test('corrupt, expired and cross-user payloads fail closed without namespace collisions', () => {
  assert.equal(inputReuseStorageKey(''), '');
  assert.notEqual(inputReuseStorageKey('a/b'), inputReuseStorageKey('a?b'));
  assert.equal(inputReuseStorageKey('用户'), `${'sovrel.input-reuse.v1.'}${encodeURIComponent('用户')}`);

  const storage = memoryStore();
  const userKey = inputReuseStorageKey('user-a');
  storage.setItem(userKey, '{broken');
  assert.deepEqual(loadInputReuseState('user-a', storage), emptyInputReuseState('user-a'));

  setInputReuseHistory('user-a', true, storage);
  recordSuccessfulInputForUser('user-a', 'private prompt', storage, Date.now());
  storage.setItem(inputReuseStorageKey('user-b'), storage.getItem(userKey)!);
  assert.deepEqual(loadInputReuseState('user-b', storage), emptyInputReuseState('user-b'));

  const payload = storage.getItem(userKey)!;
  const parsed = JSON.parse(payload);
  assert.equal(parsed.userId, 'user-a');
  assert.equal(parseInputReuseState(payload, 'user-b').entries.length, 0);
  assert.equal(serializeInputReuseState({ ...emptyInputReuseState(''), entries: [] }), null);
});

test('state parsing rejects invalid identities and preserves saved entries when history is off', () => {
  const now = 1_000_000;
  const saved = saveInputTemplate(emptyInputReuseState('user-a'), 'keep', 'Keep', now).state;
  const state = setInputReuseHistoryEnabled(saved, true);
  const recent = recordSuccessfulInput(state, 'recent', now);
  const serialized = serializeInputReuseState(
    setInputReuseHistoryEnabled(recent, false),
  )!;
  const parsed = parseInputReuseState(serialized, 'user-a', now);
  assert.equal(parsed.historyEnabled, false);
  assert.deepEqual(parsed.entries.map((entry) => entry.text), ['keep']);

  const invalid = JSON.stringify({
    ...parsed,
    entries: [{ id: inputReuseId('different'), text: 'different' }],
  });
  assert.deepEqual(parseInputReuseState(invalid, 'user-a', now), emptyInputReuseState('user-a'));
  assert.deepEqual(parseInputReuseState(serialized, 'user-b', now), emptyInputReuseState('user-b'));
});

test('a local storage failure is explicit and preserves the attempted template', () => {
  const storage = memoryStore();
  storage.setItem = () => {
    throw new Error('quota exceeded');
  };
  const result = saveNamedInputTemplate('user-a', 'preserve this text', 'Preserve', storage);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'storage_failure');
  assert.equal(result.state.entries[0].text, 'preserve this text');
  assert.equal(result.state.entries[0].title, 'Preserve');
  assert.equal(setInputReuseHistory('user-a', true, storage).ok, false);
  assert.equal(removeInputForUser('user-a', result.state.entries[0].id, storage).ok, false);
  assert.equal(clearRecentInputHistory('user-a', storage).ok, false);

  const baseline = memoryStore();
  assert.equal(setInputReuseHistory('user-b', true, baseline).ok, true);
  const persisted = memoryStore({
    [inputReuseStorageKey('user-b')]: baseline.getItem(inputReuseStorageKey('user-b'))!,
  });
  persisted.setItem = () => {
    throw new Error('quota exceeded');
  };
  const disable = setInputReuseHistory('user-b', false, persisted);
  assert.equal(disable.ok, false);
  assert.equal(disable.state.historyEnabled, true);
});

test('queued, failed and unknown deliveries are not recorded while accepted sends are recorded', () => {
  const storage = memoryStore();
  setInputReuseHistory('user-a', true, storage);
  assert.equal(
    recordDeliveredInputForUser('user-a', 'queued prompt', { mode: 'queue' }, storage),
    false,
  );
  assert.equal(recordDeliveredInputForUser('user-a', 'failed prompt', { ok: false, mode: 'start' }, storage), false);
  assert.equal(recordDeliveredInputForUser('user-a', 'unknown prompt', { mode: 'outcome_unknown' }, storage), false);
  assert.equal(recordDeliveredInputForUser('user-a', 'queued prompt', { mode: 'accepted' }, storage), true);
  assert.equal(recordDeliveredInputForUser('user-a', 'started prompt', { mode: 'start' }, storage), true);
  assert.deepEqual(
    loadInputReuseState('user-a', storage).entries.map((entry) => entry.text),
    ['started prompt', 'queued prompt'],
  );
  assert.equal(recordDeliveredInputForUser('user-a', 'older API shape', undefined, storage), false);
});
