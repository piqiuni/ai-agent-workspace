import assert from 'node:assert/strict';
import test from 'node:test';
import { api, type Turn } from '../src/lib/api';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { createSessionHistory } from '../src/views/console/sessionHistory';

function turn(id: string, status: string, text: string, completedAt: number | null): Turn {
  return {
    id,
    status,
    startedAt: completedAt === null ? null : completedAt - 100,
    completedAt,
    items: [{ id: `${id}-item`, type: 'agentMessage', text }],
  };
}

test('a reconnect snapshot updates running turns without moving the loaded prefix to the end', () => {
  const store = new TranscriptStore();
  store.reset([
    turn('old', 'completed', 'history', 100),
    turn('live', 'running', 'new streamed answer', null),
  ]);

  store.refreshSnapshot([
    turn('live', 'completed', 'finished during disconnect', 110),
    turn('new', 'completed', 'after reconnect', 120),
  ]);

  assert.deepEqual(store.getStructure().map(view => view.id), ['old', 'live', 'new']);
  assert.equal(store.getStructure()[1]?.status, 'completed');
  assert.equal(store.getItem('live-item')?.text, 'finished during disconnect');
});

test('obsolete history reads cannot change a reopened session, including its loading and error state', async t => {
  const store = new TranscriptStore();
  const first = Promise.withResolvers<Awaited<ReturnType<typeof api.session>>>();
  const second = Promise.withResolvers<Awaited<ReturnType<typeof api.session>>>();
  const current = Promise.withResolvers<Awaited<ReturnType<typeof api.session>>>();
  const requests = [first, second, current];
  const fetch = t.mock.method(api, 'session', () => requests.shift()!.promise);
  const changes: unknown[] = [];
  const open = (id: string) => createSessionHistory('host', id, store,
    loading => changes.push(loading), older => changes.push(older), error => changes.push(error));
  const a = open('a');
  const old = a.load();
  await a.load();
  assert.equal(fetch.mock.callCount(), 1);
  a.close();
  const b = open('b');
  const failed = b.load();
  b.close();
  const reopened = open('a');
  const latest = reopened.load();
  changes.length = 0;
  const response = (id: string) => ({
    turns: [turn(id, 'completed', id, 100)], hasOlder: false,
  } as Awaited<ReturnType<typeof api.session>>);
  first.resolve(response('obsolete'));
  second.reject(new Error('obsolete'));
  await Promise.all([old, failed]);
  assert.deepEqual(changes, []);
  assert.deepEqual(store.getStructure(), []);
  current.resolve(response('latest'));
  await latest;
  assert.deepEqual(changes, [false, false]);
  assert.equal(store.getStructure()[0]?.id, 'latest');
});

test('a full-history merge preserves live item text while adding the missing prefix', () => {
  const store = new TranscriptStore();
  store.reset([turn('live', 'running', 'token 2', null)]);
  store.mergeTurns([
    turn('prefix', 'completed', 'older answer', 10),
    turn('live', 'running', 'token 1', null),
  ]);
  assert.deepEqual(store.getStructure().map(view => view.id), ['prefix', 'live']);
  assert.equal(store.getItem('live-item')?.text, 'token 2');
});
