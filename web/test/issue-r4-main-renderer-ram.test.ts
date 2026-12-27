import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SESSION_PREVIEW_MAX_CHARS,
  mergeKnownSessionIndex,
  shareSessionRows,
  trimSessionSummary,
} from '../src/views/console/useSessionIndex.ts';

const row = (id: string, updatedAt = 1, preview: string | null = 'hi') =>
  ({ id, title: id, updatedAt, preview, status: 'idle', tags: ['a'] }) as any;

test('trims long previews, keeps short refs', () => {
  const short = row('a');
  assert.equal(trimSessionSummary(short), short);
  assert.equal(trimSessionSummary(row('b', 1, 'x'.repeat(5000))).preview!.length, SESSION_PREVIEW_MAX_CHARS);
});

test('shares unchanged rows across refreshes', () => {
  const prev = [row('a'), row('b')];
  const next = shareSessionRows(prev, [row('a'), row('b', 2)]);
  assert.equal(next[0], prev[0]);
  assert.notEqual(next[1], prev[1]);
});

test('known sessions are capped, incoming and pinned kept', () => {
  const old = Array.from({ length: 10 }, (_, i) => row(`o${i}`, i + 1));
  const inc = [row('n1', 100)];
  const out = mergeKnownSessionIndex(
    new Map([['h', old]]), new Map([['h', inc]]), ['h'],
    { maxPerHost: 4, pinnedIds: new Set(['o0']) },
  ).get('h')!;
  const ids = out.map((r: any) => r.id);
  assert.equal(out.length, 4);
  assert.ok(ids.includes('n1') && ids.includes('o0') && ids.includes('o9'));
});
