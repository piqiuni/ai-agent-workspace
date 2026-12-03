import assert from 'node:assert/strict';
import test from 'node:test';

import type { TurnView } from '../src/lib/transcriptStore';
import {
  flattenTranscript,
  transcriptWindowSlice,
  type TranscriptRow,
} from '../src/lib/transcriptWindow';

function structure(turns: number, itemsPerTurn = 1): TurnView[] {
  return Array.from({ length: turns }, (_, turnIndex) => ({
    id: `turn-${turnIndex}`,
    status: 'completed',
    startedAt: turnIndex,
    completedAt: turnIndex,
    itemIds: Array.from(
      { length: itemsPerTurn },
      (_, itemIndex) => `item-${turnIndex}-${itemIndex}`,
    ),
  }));
}

function rows(total: number): TranscriptRow[] {
  return Array.from({ length: total }, (_, index) => ({
    turnId: `turn-${Math.floor(index / 10)}`,
    itemId: `item-${index}`,
    turnIndex: Math.floor(index / 10),
  }));
}

test('flattenTranscript preserves turn order and reports global turn indexes', () => {
  const flattened = flattenTranscript(structure(3, 2));
  assert.equal(flattened.length, 6);
  assert.deepEqual(
    flattened.map((row) => [row.turnId, row.turnIndex]),
    [
      ['turn-0', 0],
      ['turn-0', 0],
      ['turn-1', 1],
      ['turn-1', 1],
      ['turn-2', 2],
      ['turn-2', 2],
    ],
  );
});

test('the tail window is bounded for a 1500-row transcript', () => {
  const slice = transcriptWindowSlice(rows(1500), 120, null);
  assert.equal(slice.rows.length, 120);
  assert.equal(slice.start, 1380);
  assert.equal(slice.end, 1500);
  assert.equal(slice.hiddenOlder, 1380);
  assert.equal(slice.hiddenNewer, 0);
  assert.equal(slice.rows[0]?.itemId, 'item-1380');
  assert.equal(slice.rows.at(-1)?.itemId, 'item-1499');
});

test('a pinned window keeps its start while newer rows stream in', () => {
  const before = transcriptWindowSlice(rows(1500), 120, 1260);
  assert.equal(before.start, 1260);
  assert.equal(before.hiddenNewer, 120);
  const after = transcriptWindowSlice(rows(1520), 120, 1260);
  assert.equal(after.start, 1260);
  assert.equal(after.rows[0]?.itemId, 'item-1260');
  assert.equal(after.hiddenNewer, 140);
});

test('the tail window follows appended rows and clamps after a reset', () => {
  const grown = transcriptWindowSlice(rows(1520), 120, null);
  assert.equal(grown.start, 1400);
  assert.equal(grown.hiddenNewer, 0);

  const reset = transcriptWindowSlice(rows(40), 120, 900);
  assert.equal(reset.start, 0);
  assert.equal(reset.rows.length, 40);
  assert.equal(reset.hiddenOlder, 0);
});
