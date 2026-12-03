import assert from 'node:assert/strict';
import test from 'node:test';

import type { TaskItem } from '../src/lib/api';
import {
  TASK_CENTER_FILTERS,
  filterTaskCenter,
  taskAllowedActionHint,
  taskAvailabilityLabel,
  taskConversationLabel,
  taskFilterCounts,
  taskFilterLabel,
  taskFreshnessLabel,
  taskKindLabel,
  taskProviderLabel,
  taskSourceLine,
  taskStateLabel,
  taskTitle,
} from '../src/lib/taskCenter';
import { translate } from '../src/i18n/store';
import type { Translator } from '../src/i18n/store';
import type { Locale } from '../src/i18n/types';

const tFor = (locale: Locale): Translator['t'] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor('en-US');
const tZh = tFor('zh-CN');

function task(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: `task:${overrides.nativeId ?? 'one'}`,
    kind: 'turn',
    state: 'running',
    availability: 'reachable',
    provider: 'codex',
    hostId: 'host-a',
    hostName: 'Build box',
    updatedAt: 1_700_000_000_000,
    source: 'turn_activity',
    sourceFreshness: 'live',
    allowedActions: [],
    ...overrides,
  };
}

const tasks = [
  task({ id: 'running', nativeId: 'turn-running', state: 'running' }),
  task({
    id: 'canceling',
    nativeId: 'turn-canceling',
    state: 'cancel_requested',
    availability: 'offline',
  }),
  task({ id: 'queued', nativeId: 'turn-queued', state: 'queued', availability: 'unknown' }),
  task({ id: 'approval', nativeId: 'turn-approval', state: 'waiting_approval' }),
  task({ id: 'success', nativeId: 'turn-success', state: 'succeeded' }),
  task({ id: 'failed', nativeId: 'turn-failed', state: 'failed' }),
  task({ id: 'stopped', nativeId: 'turn-stopped', state: 'stopped' }),
  task({ id: 'unknown', nativeId: 'turn-unknown', state: 'outcome_unknown' }),
  task({
    id: 'delegation',
    nativeId: 'run-1',
    kind: 'delegation_run',
    state: 'running',
    hostId: 'host-b',
    hostName: 'Remote lab',
    source: 'delegation_runtime',
    sourceFreshness: 'recent',
  }),
];

test('task center filters keep state and Host availability separate', () => {
  assert.deepEqual(
    TASK_CENTER_FILTERS.map(
      (filter) => filterTaskCenter(tasks, { filter }).length,
    ),
    [9, 3, 1, 1, 3, 1, 1],
  );
  assert.deepEqual(
    filterTaskCenter(tasks, { filter: 'host_offline' }).map((entry) => entry.id),
    ['canceling'],
  );
  assert.deepEqual(
    filterTaskCenter(tasks, { filter: 'running', kind: 'delegation_run' }).map(
      (entry) => entry.id,
    ),
    ['delegation'],
  );
  assert.deepEqual(
    filterTaskCenter(tasks, { filter: 'all', hostId: 'host-b' }).map(
      (entry) => entry.id,
    ),
    ['delegation'],
  );
});

test('task center counts respect the selected kind and Host', () => {
  const counts = taskFilterCounts(tasks, 'turn', 'host-a');
  assert.equal(counts.all, 8);
  assert.equal(counts.running, 2);
  assert.equal(counts.finished, 3);
  assert.equal(counts.host_offline, 1);
});

test('task state, kind, availability, and freshness labels are bilingual', () => {
  assert.equal(taskStateLabel('running', tZh), '运行中');
  assert.equal(taskStateLabel('queued', tZh), '排队中');
  assert.equal(taskStateLabel('waiting_approval', tZh), '等待审批');
  assert.equal(taskStateLabel('cancel_requested', tZh), '正在停止');
  assert.equal(taskStateLabel('succeeded', tZh), '已完成');
  assert.equal(taskStateLabel('failed', tZh), '失败');
  assert.equal(taskStateLabel('stopped', tZh), '已停止');
  assert.equal(taskStateLabel('outcome_unknown', tZh), '结果未知');
  assert.equal(taskStateLabel('outcome_unknown', tEn), 'Outcome unknown');

  assert.equal(taskKindLabel('delegation_run', tZh), '委派运行');
  assert.equal(taskAvailabilityLabel('offline', tZh), '主机离线');
  assert.equal(taskAvailabilityLabel('unknown', tZh), '可用性未知');
  assert.equal(taskAvailabilityLabel('reachable', tZh), null);
  assert.equal(taskFreshnessLabel('stale', tEn), 'Stale');
  assert.equal(taskFilterLabel('needs_approval', tZh), '等待审批');
  assert.equal(taskFilterLabel('host_offline', tEn), 'Host offline');

  const delegation = tasks.find((entry) => entry.id === 'delegation')!;
  assert.equal(
    taskSourceLine(delegation, tEn),
    'Source: Delegation runtime · Recent',
  );
});

test('task action hints only project backend-listed cancellation', () => {
  const cancelable = task({
    allowedActions: [
      {
        id: 'cancel_delegation_runtime',
        method: 'POST',
        path: '/api/delegations/d1/runtime/r1/cancel',
      },
    ],
  });
  assert.equal(
    taskAllowedActionHint(cancelable, tZh),
    '可由委派审查停止',
  );
  assert.equal(
    taskAllowedActionHint(
      task({
        allowedActions: [
          { id: 'retry', method: 'POST', path: '/api/tasks/retry' } as never,
        ],
      }),
      tEn,
    ),
    null,
  );
  assert.equal(taskAllowedActionHint(task(), tEn), null);
});

test('task rows use a bounded title and conversation fallback', () => {
  const titled = task({
    title: 'Review the rolling release',
    conversationId: 'thread-123456789',
  });
  assert.equal(taskTitle(titled, tEn), 'Review the rolling release');
  assert.equal(
    taskConversationLabel(titled, tEn),
    'Conversation thread-123456789',
  );

  const conversationOnly = task({
    title: undefined,
    conversationId: 'thread-abc',
  });
  assert.equal(taskTitle(conversationOnly, tZh), 'thread-abc');
  assert.equal(taskProviderLabel(task({ provider: null }), tZh), '未声明 Provider');
  assert.equal(taskTitle(task({ nativeId: 'turn-9' }), tEn), 'turn-9');
});
