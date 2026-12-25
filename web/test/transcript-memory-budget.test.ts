import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bindMemoryTrimEvent,
  DiffCacheBudget,
  SubagentTranscriptBudget,
  type SubagentTurnLike,
} from '../src/lib/transcriptMemoryBudget';
import { MEMORY_TRIM_EVENT } from '../src/lib/transcriptWindow';

function makeTurn(id: string, text: string): SubagentTurnLike {
  return { id, items: [{ text }] };
}

test('unopened subagents retain only compact metadata stubs without full transcripts', () => {
  const budget = new SubagentTranscriptBudget({
    maxOpenTranscripts: 2,
    maxTotalBytes: 64 * 1024,
    maxPreviewChars: 40,
  });

  const longText = 'subagent output '.repeat(40);
  const outcome = budget.ingestTranscript('sub-1', [makeTurn('t1', longText)], {
    title: 'Background worker',
    status: 'completed',
    updatedAt: 1000,
  });

  assert.equal(outcome.retainedFull, false);
  assert.deepEqual(outcome.evictedIds, []);
  assert.equal(budget.getFullTranscript('sub-1'), null);

  const stub = budget.getStub('sub-1');
  assert.ok(stub);
  assert.equal(stub.turnCount, 1);
  assert.equal(stub.itemCount, 1);
  assert.equal(stub.preview.length, 40);
  assert.equal(stub.fullRetained, false);
  assert.equal(budget.stats().totalBytes, 0);
  assert.equal(budget.stats().fullCount, 0);
  assert.equal(budget.stats().stubCount, 1);
});

test('open subagent budget evicts LRU non-active entries while preserving active subagent', () => {
  const budget = new SubagentTranscriptBudget({
    maxOpenTranscripts: 2,
    maxTotalBytes: 1024,
    maxPreviewChars: 80,
  });

  budget.openSubagent('sub-a', false);
  budget.ingestTranscript('sub-a', [makeTurn('t1', 'a'.repeat(300))], { status: 'completed' });

  budget.openSubagent('sub-b', false);
  budget.ingestTranscript('sub-b', [makeTurn('t2', 'b'.repeat(300))], { status: 'running' });

  // Reading sub-a refreshes its recency, so sub-b becomes oldest.
  assert.ok(budget.getFullTranscript('sub-a'));

  budget.openSubagent('sub-c', true);
  const result = budget.ingestTranscript('sub-c', [makeTurn('t3', 'c'.repeat(500))], {
    status: 'running',
  });

  assert.equal(result.retainedFull, true);
  assert.ok(result.evictedIds.includes('sub-b'));
  assert.ok(budget.getFullTranscript('sub-c'), 'active subagent stays retained');
  assert.equal(budget.getFullTranscript('sub-b'), null, 'evicted subagent drops full turns');
  assert.ok(budget.getStub('sub-b'), 'evicted subagent keeps metadata stub');
  assert.equal(budget.getStub('sub-b')?.fullRetained, false);

  // Closing the active subagent drops its full turns immediately.
  assert.equal(budget.closeSubagent('sub-c'), true);
  assert.equal(budget.getFullTranscript('sub-c'), null);
  assert.equal(budget.getStub('sub-c')?.opened, false);
  assert.equal(budget.stats().activeId, null);

  // Re-open sub-a as active and trim while keeping active.
  budget.setActiveSubagent('sub-a');
  budget.ingestTranscript('sub-a', [makeTurn('t4', 'active')]);
  const keptTrim = budget.trim({ keepActive: true });
  assert.equal(keptTrim.evictedCount, 0);
  assert.ok(budget.getFullTranscript('sub-a'));

  const fullTrim = budget.trim({ keepActive: false });
  assert.equal(fullTrim.evictedCount, 1);
  assert.equal(budget.stats().fullCount, 0);
  assert.equal(budget.stats().totalBytes, 0);
});

test('diff cache budget caps single entry size, avoids splitting surrogates, and evicts LRU', () => {
  const cache = new DiffCacheBudget({
    maxEntries: 2,
    maxTotalBytes: 1024,
    maxSingleDiffBytes: 256,
  });

  const oversized = `${'🚀'.repeat(80)}tail`;
  const entry = cache.set('ws1:file-a', oversized, 100);
  assert.equal(entry.truncated, true);
  assert.ok(entry.storedBytes <= 256);
  assert.ok(entry.originalBytes > entry.storedBytes);
  const lastCode = entry.text.charCodeAt(entry.text.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, 'must not leave dangling surrogate');

  cache.setPinnedKey('ws1:file-a');
  cache.set('ws1:file-b', 'b'.repeat(200), 101);
  cache.set('ws2:file-c', 'c'.repeat(200), 102);

  assert.ok(cache.get('ws1:file-a'), 'pinned diff stays retained');
  assert.equal(cache.get('ws1:file-b'), undefined, 'oldest unpinned entry evicted');
  assert.ok(cache.get('ws2:file-c'));

  assert.equal(cache.evictByPrefix('ws1:'), 0, 'pinned key spared by prefix eviction');
  assert.equal(cache.evictByPrefix('ws2:'), 1);
  assert.equal(cache.stats().entries, 1);

  const trimmed = cache.trim({ keepPinned: false });
  assert.equal(trimmed.evictedCount, 1);
  assert.equal(cache.stats().totalBytes, 0);
});

test('bindMemoryTrimEvent no-ops without window and fires on custom trim event', () => {
  const detachNoop = bindMemoryTrimEvent(() => {
    throw new Error('should not run');
  });
  detachNoop();

  const target = new EventTarget();
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  };

  let calls = 0;
  const detach = bindMemoryTrimEvent(() => {
    calls += 1;
  });
  try {
    target.dispatchEvent(new Event(MEMORY_TRIM_EVENT));
    assert.equal(calls, 1);
    detach();
    target.dispatchEvent(new Event(MEMORY_TRIM_EVENT));
    assert.equal(calls, 1);
  } finally {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});
