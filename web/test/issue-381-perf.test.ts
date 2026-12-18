import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Turn } from '../src/lib/api';
import { TranscriptStore } from '../src/lib/transcriptStore';

function makeTurn(text: string): Turn {
  return {
    id: 't1',
    status: 'running',
    startedAt: 100,
    completedAt: null,
    items: [
      { id: 'i1', type: 'userMessage', text: 'prompt' },
      { id: 'i2', type: 'agentMessage', text },
    ],
  };
}

test('TranscriptStore.notifyExisting skips listeners when item content is unchanged', () => {
  const store = new TranscriptStore();
  store.reset([makeTurn('hello')]);

  const userUpdates: string[] = [];
  const agentUpdates: string[] = [];
  store.subscribeItem('i1', (item) => userUpdates.push(item.text ?? ''));
  store.subscribeItem('i2', (item) => agentUpdates.push(item.text ?? ''));

  // Re-applying identical items (new object references from JSON.parse) notifies nobody.
  store.applyTurn(makeTurn('hello'));
  assert.deepEqual(userUpdates, []);
  assert.deepEqual(agentUpdates, []);

  // Updating only i2 notifies only i2 listener.
  store.applyTurn(makeTurn('hello world'));
  assert.deepEqual(userUpdates, []);
  assert.deepEqual(agentUpdates, ['hello world']);
});

test('QuickWindowTranscript defers REST fallback until after SSE open', () => {
  const filePath = path.resolve(
    import.meta.dirname,
    '../src/views/quickWindow/QuickWindowTranscript.tsx',
  );
  const source = fs.readFileSync(filePath, 'utf8');
  const connectIdx = source.indexOf('connectSessionStream(');
  const fallbackIdx = source.indexOf('window.setTimeout(');
  const apiSessionIdx = source.indexOf('api.session(');

  assert.ok(connectIdx > 0, 'must open SSE stream');
  assert.ok(fallbackIdx > connectIdx, 'fallback timer must be scheduled after opening SSE');
  assert.ok(apiSessionIdx > fallbackIdx, 'api.session must only run inside delayed fallback');
  assert.match(source, /8_000/);
});
