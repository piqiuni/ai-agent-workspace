import assert from 'node:assert/strict';
import test from 'node:test';

import type { KeyValueStore } from '../src/lib/desktop';
import {
  composerDraftKey,
  MAX_DRAFT_CHARS,
  readComposerDraft,
  writeComposerDraft,
} from '../src/lib/composerDraft';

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

test('drafts are scoped by Host and session', () => {
  const store = memoryStore();
  writeComposerDraft(store, 'host-a', 's1', 'first draft', 10);
  writeComposerDraft(store, 'host-a', 's2', 'second draft', 20);

  assert.equal(composerDraftKey('host-a', 's1'), 'codex.draft.host-a:s1');
  assert.equal(composerDraftKey('', 's1'), '');
  assert.deepEqual(readComposerDraft(store, 'host-a', 's1'), {
    text: 'first draft',
    updatedAt: 10,
  });
  assert.deepEqual(readComposerDraft(store, 'host-a', 's2'), {
    text: 'second draft',
    updatedAt: 20,
  });
  assert.equal(readComposerDraft(store, 'host-b', 's1'), null);
});

test('blank or whitespace-only text removes the stored draft', () => {
  const store = memoryStore();
  writeComposerDraft(store, 'host-a', 's1', 'keep me');
  assert.equal(writeComposerDraft(store, 'host-a', 's1', '   '), null);
  assert.equal(readComposerDraft(store, 'host-a', 's1'), null);
  assert.equal(store.getItem(composerDraftKey('host-a', 's1')), null);
});

test('invalid payloads are ignored instead of failing the composer', () => {
  const store = memoryStore({
    [composerDraftKey('host-a', 's1')]: '{not json',
    [composerDraftKey('host-a', 's2')]: JSON.stringify({ text: '', updatedAt: 1 }),
    [composerDraftKey('host-a', 's3')]: JSON.stringify({ text: 42 }),
  });

  assert.equal(readComposerDraft(store, 'host-a', 's1'), null);
  assert.equal(readComposerDraft(store, 'host-a', 's2'), null);
  assert.equal(readComposerDraft(store, 'host-a', 's3'), null);
});

test('stored drafts are bounded without trimming the visible text', () => {
  const store = memoryStore();
  const oversized = 'x'.repeat(MAX_DRAFT_CHARS + 100);
  const draft = writeComposerDraft(store, 'host-a', 's1', oversized, 5);

  assert.equal(draft?.text.length, MAX_DRAFT_CHARS);
  assert.equal(readComposerDraft(store, 'host-a', 's1')?.text.length, MAX_DRAFT_CHARS);
});

test('storage failures do not throw from read or write', () => {
  const store: KeyValueStore = {
    getItem() {
      throw new Error('storage unavailable');
    },
    setItem() {
      throw new Error('storage unavailable');
    },
    removeItem() {
      throw new Error('storage unavailable');
    },
  };

  assert.equal(readComposerDraft(store, 'host-a', 's1'), null);
  assert.deepEqual(writeComposerDraft(store, 'host-a', 's1', 'draft', 1), {
    text: 'draft',
    updatedAt: 1,
  });
  assert.equal(writeComposerDraft(store, 'host-a', 's1', ''), null);
});

