import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkItem } from '../src/lib/api/types/pm';
import { emptyFilter, filterTasks, moveActiveIndex, reconcileSelection, statusCounts, taskDataset,
  TASK_STATUSES, visibleRange } from '../src/views/plan/tasks/model';
import { defaultTaskView, parseTaskView, preferenceKey, serializeTaskView } from '../src/views/plan/tasks/preferences';
import { executeBulk, previewBulk } from '../src/views/plan/tasks/bulk';

function item(index = 0): WorkItem {
  return { id: `MD-${index}`, ref: `MD-${index}`, title: `Task ${index}`, type: 'task',
    phase: null, status: TASK_STATUSES[index % TASK_STATUSES.length]!, priority: 'p1',
    ownerFiles: [], dependsOn: [], parentRef: null, githubIssue: null, dod: [], body: '',
    updatedAt: 123, contentDigest: `digest-${index}`, labels: ['research'], keyResultRefs: ['canonical-kr'],
    dueDate: '2026-01-01T00:00:00Z' };
}
const project = (id: string, items = [item()], tracker = 'markdown') => ({ id, name: id, tracker, items });

test('all views share eight-state filtered rows and canonical project/tracker identity', () => {
  const rows = taskDataset([project('a', Array.from({ length: 8 }, (_, i) => item(i))), project('b')]);
  assert.equal(new Set(rows.map(row => row.key)).size, 9);
  assert.notEqual(rows[0]!.key, rows[8]!.key);
  assert.equal(statusCounts(rows).cancelled, 1);
  assert.equal(statusCounts(rows).inbox, 2);
  const filter = { ...emptyFilter(), projects: ['a'], statuses: ['cancelled' as const],
    priorities: ['p1' as const], labels: ['research'], keyResults: ['canonical-kr'] };
  assert.deepEqual(filterTasks(rows, filter, Date.now()).map(row => row.item.ref), ['MD-7']);
  assert.equal(filterTasks(rows, { ...emptyFilter(), due: 'overdue' }, Date.now()).length, 7);
  assert.equal(filterTasks(rows, { ...emptyFilter(), labels: ['missing'] }, Date.now()).length, 0);
});
test('revocation removes dataset and selection; duplicate source identities fail closed', () => {
  const initial = taskDataset([project('a'), project('b')]);
  const selected = new Set(initial.map(row => row.key));
  const revoked = taskDataset([project('a')]);
  assert.deepEqual([...reconcileSelection(selected, revoked)], [initial[0]!.key]);
  assert.equal(taskDataset([project('a', [item(), item()])]).length, 0);
  assert.equal(reconcileSelection(selected, taskDataset([])).size, 0);
});
test('calendar deadlines reject normalized invalid dates and expire at the default UTC day end', () => {
  const rows = taskDataset([project('a', [{ ...item(), dueDate: '2026-02-31' },
    { ...item(1), dueDate: '2026-02-28' }])]);
  const now = Date.parse('2026-02-28T12:00:00Z');
  assert.equal(filterTasks(rows, { ...emptyFilter(), due: 'dated' }, now).length, 1);
  assert.equal(filterTasks(rows, { ...emptyFilter(), due: 'overdue' }, now).length, 0);
  assert.equal(filterTasks(rows, { ...emptyFilter(), due: 'overdue' }, Date.parse('2026-03-01T00:00:00Z')).length, 1);
});
test('saved views preserve filters and ordered columns, isolate users and reject malformed preferences', () => {
  const view = defaultTaskView();
  view.name = 'Review';
  view.columns.reverse();
  view.filter.statuses = ['cancelled'];
  assert.deepEqual(parseTaskView(serializeTaskView(view)), view);
  assert.notEqual(preferenceKey('alice', 'all'), preferenceKey('bob', 'all'));
  assert.notEqual(preferenceKey('alice', 'all'), preferenceKey('alice', 'project:a'));
  assert.deepEqual(parseTaskView('{'), defaultTaskView());
  const sanitized = parseTaskView(JSON.stringify({ version: 1, view: {
    columns: ['title', 'title', 'script'], filter: { statuses: ['cancelled', 'invented'], priorities: ['p9'] },
  } }));
  assert.equal(sanitized.columns.length, 8);
  assert.equal(sanitized.columns[0], 'title');
  assert.deepEqual(sanitized.filter.statuses, ['cancelled']);
  assert.deepEqual(sanitized.filter.priorities, []);
});
test('ten thousand rows mount only a bounded window with deterministic keyboard movement', () => {
  const rows = taskDataset(Array.from({ length: 100 }, (_, i) => project(String(i),
    Array.from({ length: 100 }, (_, j) => item(j)))));
  assert.equal(rows.length, 10_000);
  const first = visibleRange(rows.length, 0, 600);
  assert.ok(first.end - first.start <= 23);
  const last = visibleRange(rows.length, 399400, 600);
  assert.equal(last.end, 10_000);
  assert.equal(moveActiveIndex(0, 'ArrowUp', rows.length), 0);
  assert.equal(moveActiveIndex(0, 'End', rows.length), 9999);
  assert.equal(moveActiveIndex(9999, 'ArrowDown', rows.length), 9999);
  assert.equal(moveActiveIndex(9999, 'Home', rows.length), 0);
  assert.equal(moveActiveIndex(0, 'Home', 0), -1);
  assert.deepEqual(visibleRange(0, 399400, 600), { start: 0, end: 0, offset: 0, totalHeight: 0 });
});
test('batch survives fence storage failures and rechecks access between writes', async () => {
  const rows = taskDataset([project('a', [item(0), item(1), item(2)])]);
  const preview = previewBulk(rows, new Set(rows.map(row => row.key)), { status: 'ready' }, new Set());
  let writes = 0;
  const results = await executeBulk(preview, {
    allowed: row => row.item.ref !== 'MD-2' || writes === 0,
    fence: () => {},
    clearFence: () => { throw new Error('disk unavailable'); },
    write: async row => { writes++; if (row.item.ref === 'MD-0') throw { status: 409 }; },
  });
  assert.deepEqual(results.map(result => result.outcome), ['conflict', 'unknown', 'readonly']);
  assert.equal(writes, 2);
  const rejected = await executeBulk(preview, {
    allowed: () => true, fence: () => { throw new Error('disk unavailable'); },
    clearFence: () => {}, write: async () => { writes++; },
  });
  assert.ok(rejected.every(result => result.outcome === 'rejected'));
  assert.equal(writes, 2);
});
test('batch preview captures CAS and readonly reasons; partial failures never retry unknown writes', async () => {
  const rows = taskDataset([project('a', [item(0), item(1), item(2), item(3)]),
    project('github', [item()], 'github:fixture/repo'),
    project('legacy', [{ ...item(), contentDigest: null }])]);
  const unknown = new Set<string>();
  const preview = previewBulk(rows, new Set(rows.map(row => row.key)), { priority: 'p0' }, unknown);
  assert.equal(preview[0]!.patch.expectedDigest, 'digest-0');
  assert.equal(preview[4]!.blocked, 'github_conditional_unsupported');
  assert.equal(preview[5]!.blocked, 'missing_revision');
  const writes: string[] = [];
  const options = {
    allowed: () => true,
    fence: (key: string) => { if (unknown.has(key)) throw new Error('pending'); unknown.add(key); },
    clearFence: (key: string) => { unknown.delete(key); },
    write: async (row: typeof rows[number]) => {
      writes.push(row.key);
      if (row.item.ref === 'MD-1') throw { status: 409 };
      if (row.item.ref === 'MD-2') throw { status: 500 };
      if (row.item.ref === 'MD-3') throw { status: 403 };
    },
  };
  assert.deepEqual((await executeBulk(preview, options)).map(result => result.outcome),
    ['saved', 'conflict', 'unknown', 'rejected', 'readonly', 'readonly']);
  assert.equal(writes.length, 4);
  const next = previewBulk(rows, new Set([rows[2]!.key]), { priority: 'p0' }, unknown);
  assert.equal(next[0]!.blocked, 'unknown_write');
  await executeBulk(next, options);
  assert.equal(writes.length, 4);
  const revoked = await executeBulk(preview.slice(0, 1), { ...options, allowed: () => false });
  assert.equal(revoked[0]!.outcome, 'readonly');
  assert.equal(writes.length, 4);
});
