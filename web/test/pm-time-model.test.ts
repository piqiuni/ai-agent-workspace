import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkItem } from '../src/lib/api/types/pm';
import { emptyFilter, filterTasks, taskDataset } from '../src/views/plan/tasks/model';
import { calendarDay, isOverdue, moveWindow, validZone, windowDays } from '../src/views/plan/tasks/time/dates';
import { dependencyStates } from '../src/views/plan/tasks/time/dependencies';
import { defaultTaskView, parseTaskView, serializeTaskView } from '../src/views/plan/tasks/preferences';

const item = (ref: string, dependsOn: string[] = [], status = 'ready'): WorkItem => ({
  id: ref, ref, title: ref, type: 'task', phase: null, status: status as WorkItem['status'], priority: 'p1',
  ownerFiles: [], dependsOn, parentRef: null, githubIssue: null, dod: [], body: '', updatedAt: 1,
});
const project = (id: string, items: WorkItem[], timeZone = 'UTC') => ({ id, name: id, tracker: 'markdown', items, timeZone });
test('date-only deadlines and offset instants share project-zone calendar semantics across DST', () => {
  assert.equal(calendarDay('2026-03-08', 'America/New_York'), '2026-03-08');
  assert.equal(calendarDay('2026-03-09T01:00:00Z', 'America/New_York'), '2026-03-08');
  assert.equal(calendarDay('2026-03-09T01:00:00Z', 'Asia/Shanghai'), '2026-03-09');
  assert.equal(calendarDay('2026-02-30'), null);
  assert.equal(calendarDay('2026-02-30T00:00:00Z'), null);
  assert.equal(calendarDay('2026-03-08T01:00:00'), null);
  assert.equal(validZone('invented/zone'), false);
  assert.equal(isOverdue('2026-03-08', Date.parse('2026-03-09T03:59:59Z'), 'America/New_York'), false);
  assert.equal(isOverdue('2026-03-08', Date.parse('2026-03-09T04:00:00Z'), 'America/New_York'), true);
  const rows = taskDataset([project('ny', [{ ...item('one'), dueDate: '2026-03-08' }], 'America/New_York')]);
  assert.equal(filterTasks(rows, { ...emptyFilter(), due: 'overdue' }, Date.parse('2026-03-09T03:00:00Z')).length, 0);
});
test('calendar windows remain bounded, Monday aligned, and preserve month-end navigation', () => {
  assert.equal(windowDays('2026-03-08', 'week').length, 7);
  assert.equal(windowDays('2026-03-08', 'week')[0], '2026-03-02');
  assert.equal(windowDays('2026-02-28', 'month').length, 42);
  assert.equal(moveWindow('2026-01-31', 'month', 1), '2026-02-01');
  assert.equal(moveWindow('2026-12-31', 'month', 1), '2027-01-01');
  assert.equal(moveWindow('2026-03-08', 'week', 1), '2026-03-15');
});
test('dependencies are tracker/project scoped, unknown refs stay unknown and SCC membership is exact', () => {
  const rows = taskDataset([project('a', [item('one', ['two']), item('two', ['one']), item('three', ['one']),
    item('four', ['missing']), item('finished', ['missing'], 'done'), item('after', ['finished'])]),
  project('b', [item('missing')])]);
  const states = [...dependencyStates(rows).values()];
  assert.deepEqual(states.filter(state => state.cycle).map(state => state.row.item.ref), ['one', 'two']);
  assert.equal(states.find(state => state.row.item.ref === 'three')!.blocked, true);
  assert.deepEqual(states.find(state => state.row.item.ref === 'four')!.unknown, ['missing']);
  assert.equal(states.find(state => state.row.item.ref === 'after')!.blocked, false);
  assert.equal(taskDataset([]).length, 0);
});
test('very long dependency chains are iterative with capped indentation', () => {
  const rows = taskDataset([project('a', Array.from({ length: 30_000 }, (_, i) => item(String(i), i ? [String(i - 1)] : [])))]);
  const states = dependencyStates(rows);
  assert.equal(states.size, 30_000);
  assert.equal(states.get(rows[29_999]!.key)!.level, 8);
  assert.equal([...states.values()].some(state => state.cycle), false);
});
test('saved time modes remain compatible with old view preferences', () => {
  for (const mode of ['calendar', 'timeline', 'dependencies'] as const) {
    const view = { ...defaultTaskView(), mode };
    assert.deepEqual(parseTaskView(serializeTaskView(view)), view);
  }
});
