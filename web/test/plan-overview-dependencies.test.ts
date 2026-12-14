import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkItem } from '../src/lib/api';
import { hasUnresolvedDependency } from '../src/views/plan/PlanOverview';
import { canonicalItemRef } from '../src/views/plan/workItemEdit';

test('overview resolves dependencies only within the matching project and tracker', () => {
  const done = { ref: 'MD-001', status: 'done', dependsOn: [] } as unknown as WorkItem;
  const task = (ref: string) => ({ dependsOn: [ref] } as WorkItem);
  assert.equal(hasUnresolvedDependency(task('MD-001'), [done], 'project', 'markdown'), false);
  assert.equal(hasUnresolvedDependency(task(canonicalItemRef('project', 'MD-001', 'markdown')), [done], 'project', 'markdown'), false);
  for (const ref of [
    canonicalItemRef('other-project', 'MD-001', 'markdown'),
    canonicalItemRef('project', 'MD-001', 'github:org/repo'),
    'sovrel-ref:v1:invalid', 'MD-404',
  ]) assert.equal(hasUnresolvedDependency(task(ref), [done], 'project', 'markdown'), true);
  assert.equal(hasUnresolvedDependency(task('MD-001'), [{ ...done, status: 'ready' }], 'project', 'markdown'), true);
  assert.equal(hasUnresolvedDependency(task('MD-001'), [{ ...done, status: 'cancelled' }], 'project', 'markdown'), false);
});
