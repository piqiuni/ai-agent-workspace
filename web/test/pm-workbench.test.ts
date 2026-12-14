import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkItem } from '../src/lib/api/types/pm';
import type { PmRunView } from '../src/lib/api/types/pmRuns';
import { canonicalItemRef } from '../src/views/plan/workItemEdit';
import { parseWorkbenchLocation, workbenchEntries } from '../src/views/plan/workbench/model';

const item = (ref: string, status: WorkItem['status'], dependsOn: string[] = []): WorkItem => ({
  id: ref, ref, status, dependsOn, title: ref, type: 'task', phase: null,
  priority: 'p2', ownerFiles: [], parentRef: null, githubIssue: null,
  dod: [], body: '', updatedAt: 1,
});
const run = (ref: string, state: PmRunView['state'], projectId = 'p1'): PmRunView => ({
  id: `run-${ref}`, projectId, nativeRef: ref,
  canonicalRef: canonicalItemRef(projectId, ref, 'markdown'), trackerInstanceId: 'markdown',
  originResolution: 'resolved', operationId: 'op', role: 'primary',
  workspaceId: null, taskWorkspaceId: null, hostId: null, provider: null,
  sessionId: null, branch: null, worktreePath: null, createdAt: 1,
  startedAt: null, endedAt: null, state, revision: 1, source: 'run',
  availability: 'unknown', worktreeValidity: 'unknown', workspaceValidity: 'unknown',
});

test('workbench ranks attention, dependencies, execution and continuation independently', () => {
  const entries = workbenchEntries('p1', 'markdown', [
    item('MD-001', 'ready'), item('MD-002', 'in_progress'),
    item('MD-003', 'ready', ['MD-missing']), item('MD-004', 'review'),
    item('MD-005', 'done'), item('MD-006', 'cancelled'),
  ], [run('MD-001', 'running'), run('MD-002', 'completed')]);
  assert.deepEqual(entries.map(entry => [entry.item.ref, entry.group]), [
    ['MD-004', 'attention'], ['MD-003', 'blocked'],
    ['MD-001', 'running'], ['MD-002', 'continue'],
  ]);
  assert.equal(entries.at(-1)?.item.status, 'in_progress');
});

test('same native task in another project or tracker cannot claim running status', () => {
  const wrongTracker = { ...run('MD-001', 'running'), trackerInstanceId: 'github:a/b' };
  const entries = workbenchEntries('p1', 'markdown', [item('MD-001', 'ready')],
    [run('MD-001', 'running', 'p2'), wrongTracker]);
  assert.equal(entries[0]?.group, 'continue');
  assert.equal(entries[0]?.run, null);
});

test('return locations accept known routes and bounded finite scroll values only', () => {
  assert.deepEqual(parseWorkbenchLocation(JSON.stringify({
    projectId: 'p1', tab: 'overview', scrollTop: 240,
  })), { projectId: 'p1', tab: 'overview', scrollTop: 240 });
  for (const value of [null, '{}', '{', JSON.stringify({
    projectId: 'p1', tab: 'script', scrollTop: 0,
  }), JSON.stringify({ projectId: 'p1', tab: 'overview', scrollTop: -1 })]) {
    assert.equal(parseWorkbenchLocation(value), null);
  }
});
