import assert from 'node:assert/strict';
import test from 'node:test';
import { formatRelativeTimestamp } from '../src/features/runs/presentation';
import {
  RUNS_TASK_FILTERS,
  availableTaskActions,
  deriveDelegationState,
  filterRunsTasks,
  projectRunsSnapshot,
  runsTaskFilterCounts,
  summarizeRunsTasks,
  swarmLifecycleTone,
  swarmMemberStateTone,
  taskStateTone,
} from '../src/features/runs/projection';
import {
  parseRunsDelegation,
  parseRunsSnapshot,
} from '../src/features/runs/validation';
import {
  NOW,
  capabilities,
  delegation,
  snapshot,
  swarm,
  task,
} from './runs-test-fixtures';

test('task projection matches desktop states, ordering, filters and tones', () => {
  const tasks = [
    task({ id: 'task:e', state: 'failed', availability: 'offline', updatedAt: NOW - 2_000 }),
    task({ id: 'task:a', state: 'waiting_approval', updatedAt: NOW }),
    task({ id: 'task:c', state: 'running', updatedAt: NOW }),
    task({ id: 'task:d', state: 'outcome_unknown', updatedAt: NOW - 500 }),
    task({ id: 'task:b', state: 'succeeded', updatedAt: NOW - 1_000 }),
    task({ id: 'task:f', state: 'stopped', updatedAt: NOW - 3_000 }),
    task({ id: 'task:g', state: 'queued', updatedAt: NOW - 4_000 }),
    task({ id: 'task:h', state: 'cancel_requested', updatedAt: NOW - 5_000 }),
    task({ id: 'task:i', state: 'vendor_pause', updatedAt: NOW - 6_000 }),
  ];
  const parsed = parseRunsSnapshot(
    snapshot({ tasks, delegations: [], swarms: [] }),
  );
  assert.ok(parsed);
  const projection = projectRunsSnapshot(parsed);
  assert.deepEqual(
    projection.tasks.map((entry) => entry.id),
    ['task:a', 'task:c', 'task:d', 'task:b', 'task:e', 'task:f', 'task:g', 'task:h', 'task:i'],
  );
  assert.equal(
    projection.tasks.find((entry) => entry.id === 'task:i')?.state,
    'outcome_unknown',
  );

  assert.deepEqual(
    filterRunsTasks(projection.tasks, { filter: 'running' }).map((entry) => entry.id),
    ['task:c', 'task:h'],
  );
  assert.deepEqual(
    filterRunsTasks(projection.tasks, { filter: 'finished' }).map((entry) => entry.id),
    ['task:b', 'task:e', 'task:f'],
  );
  assert.deepEqual(
    filterRunsTasks(projection.tasks, { filter: 'outcome_unknown' }).map((entry) => entry.id),
    ['task:d', 'task:i'],
  );
  assert.deepEqual(
    filterRunsTasks(projection.tasks, { filter: 'host_offline' }).map((entry) => entry.id),
    ['task:e'],
  );
  assert.equal(filterRunsTasks(projection.tasks, { filter: 'queued' }).length, 1);
  assert.equal(filterRunsTasks(projection.tasks, { filter: 'needs_approval' }).length, 1);

  const counts = runsTaskFilterCounts(projection.tasks);
  assert.deepEqual(Object.keys(counts), [...RUNS_TASK_FILTERS]);
  assert.equal(counts.all, 9);
  assert.equal(counts.running, 2);
  assert.equal(counts.finished, 3);
  assert.equal(counts.outcome_unknown, 2);
  assert.equal(counts.host_offline, 1);

  assert.deepEqual(summarizeRunsTasks(projection.tasks), {
    total: 9,
    active: 2,
    queued: 1,
    waiting: 1,
    failed: 1,
    unknown: 2,
    finished: 3,
    succeeded: 1,
    stopped: 1,
    cancelRequested: 1,
  });
  assert.equal(taskStateTone('running'), 'accent');
  assert.equal(taskStateTone('waiting_approval'), 'warning');
  assert.equal(taskStateTone('succeeded'), 'success');
  assert.equal(taskStateTone('failed'), 'danger');
  assert.equal(taskStateTone('outcome_unknown'), 'danger');
  assert.notEqual(taskStateTone('failed'), taskStateTone('succeeded'));
});

test('task actions require capability, live reachability and an active delegation', () => {
  const rawAction = {
    id: 'cancel_delegation_runtime',
    method: 'POST',
    path: '/api/delegations/delegation-1/runtime/exec-1/cancel',
  };
  const base = task({
    id: 'task:delegate',
    kind: 'delegation_run',
    state: 'running',
    availability: 'reachable',
    sourceFreshness: 'live',
    allowedActions: [rawAction, { id: 'retry' }],
  });
  const parseWith = (
    overrides: {
      readonly capabilities?: Record<string, unknown>;
      readonly task?: Record<string, unknown>;
    } = {},
  ) =>
    parseRunsSnapshot(
      snapshot({
        capabilities: capabilities(overrides.capabilities ?? {}),
        tasks: [
          task({
            ...base,
            ...overrides.task,
          }),
        ],
        delegations: [],
        swarms: [],
      }),
    );

  const supported = parseWith();
  assert.ok(supported);
  const projection = projectRunsSnapshot(supported);
  const projected = projection.tasks[0]!;
  assert.deepEqual(projected.allowedActions, [
    { id: 'cancel_delegation_runtime', requiresConfirmation: true },
  ]);
  assert.deepEqual(Object.keys(projected.allowedActions[0]!), [
    'id',
    'requiresConfirmation',
  ]);
  assert.equal(
    JSON.stringify(projected.allowedActions).includes('/api/delegations'),
    false,
  );
  assert.equal(availableTaskActions(projected, projection, 'ready').length, 1);
  assert.equal(availableTaskActions(projected, projection, 'offline').length, 0);
  assert.equal(availableTaskActions(projected, projection, 'stale').length, 0);

  for (const capability of ['unsupported', 'unknown']) {
    const parsed = parseWith({ capabilities: { cancelDelegation: capability } });
    assert.ok(parsed);
    assert.equal(projectRunsSnapshot(parsed).tasks[0]?.allowedActions.length, 0);
  }
  for (const overrides of [
    { state: 'queued' },
    { state: 'waiting_approval' },
    { state: 'cancel_requested' },
    { state: 'failed' },
    { state: 'outcome_unknown' },
    { kind: 'turn' },
    { availability: 'offline' },
    { availability: 'unknown' },
    { sourceFreshness: 'stale' },
    { sourceFreshness: 'unknown' },
  ]) {
    const parsed = parseWith({ task: overrides });
    assert.ok(parsed);
    assert.equal(
      projectRunsSnapshot(parsed).tasks[0]?.allowedActions.length,
      0,
      JSON.stringify(overrides),
    );
  }

  const malformed = parseWith({
    task: {
      allowedActions: [
        {
          id: 'cancel_delegation_runtime',
          method: 'POST',
          path: 'C:/Users/alice/cancel',
        },
      ],
    },
  });
  assert.ok(malformed);
  assert.equal(projectRunsSnapshot(malformed).tasks[0]?.allowedActions.length, 0);
});

test('delegation projection derives desktop task semantics and stays read-only', () => {
  const cases: Array<{
    readonly id: string;
    readonly overrides: Record<string, unknown>;
    readonly expected: ReturnType<typeof deriveDelegationState>;
  }> = [
    { id: 'queued-exec', overrides: { executionState: 'queued' }, expected: 'queued' },
    { id: 'dispatching', overrides: { executionState: 'dispatching' }, expected: 'running' },
    { id: 'running', overrides: { executionState: 'running' }, expected: 'running' },
    {
      id: 'cancel-requested',
      overrides: { executionState: 'cancel_requested' },
      expected: 'cancel_requested',
    },
    { id: 'succeeded', overrides: { executionState: 'succeeded' }, expected: 'succeeded' },
    {
      id: 'completed-diff',
      overrides: { executionState: 'completed_with_diff' },
      expected: 'succeeded',
    },
    { id: 'failed', overrides: { executionState: 'failed' }, expected: 'failed' },
    { id: 'canceled', overrides: { executionState: 'canceled' }, expected: 'stopped' },
    {
      id: 'outcome-unknown',
      overrides: { executionState: 'outcome_unknown' },
      expected: 'outcome_unknown',
    },
    {
      id: 'active-projection',
      overrides: { executionState: null, queueState: 'active' },
      expected: 'running',
    },
    {
      id: 'dependency-queue',
      overrides: { executionState: null, queueState: 'blocked_by_dependencies' },
      expected: 'queued',
    },
    {
      id: 'plan-canceled',
      overrides: {
        executionState: null,
        planState: 'canceled',
        queueState: 'terminal',
      },
      expected: 'stopped',
    },
    {
      id: 'no-evidence',
      overrides: { executionState: null, queueState: 'terminal' },
      expected: 'outcome_unknown',
    },
  ];
  const delegations = cases.map((entry, index) =>
    delegation({
      id: entry.id,
      updatedAt: NOW - index * 1_000,
      summaryStatus: entry.id === 'succeeded' ? 'available' : 'not_generated',
      summaryText: 'Kept only when available',
      allowedActions: [
        {
          id: 'cancel_delegation_runtime',
          method: 'POST',
          path: '/api/delegations/x/runtime/y/cancel',
        },
      ],
      ...entry.overrides,
    }),
  );
  const parsed = parseRunsSnapshot(
    snapshot({ tasks: [], delegations, swarms: [] }),
  );
  assert.ok(parsed);
  const projection = projectRunsSnapshot(parsed);
  for (const entry of cases) {
    const projected = projection.delegations.find((item) => item.id === entry.id);
    assert.equal(projected?.state, entry.expected, entry.id);
    assert.equal(projected?.allowedActions.length, 0, entry.id);
    assert.equal(
      projected?.summaryText,
      entry.id === 'succeeded' ? 'Kept only when available' : null,
      entry.id,
    );
  }
  assert.equal(
    parseRunsDelegation(
      delegation({
        id: 'raw',
        executionState: 'vendor-specific',
      }),
    )?.executionState,
    'unknown',
  );
});

test('swarm summaries follow session lifecycle and never infer completion', () => {
  const parsed = parseRunsSnapshot(
    snapshot({
      tasks: [],
      delegations: [],
      swarms: [
        swarm({
          conversationId: 'live',
          sessionStatus: 'running',
          activeCount: 9,
          waitingCount: 9,
          stoppedCount: 9,
          totalMembers: 4,
          planDone: 4,
          planTotal: 4,
          updatedAt: NOW,
          members: [
            {
              name: 'worker-b',
              role: 'worker',
              model: 'Model',
              state: 'working',
              workspaceMode: 'branch',
            },
            {
              name: 'worker-a',
              role: 'coordinator',
              model: null,
              state: 'working',
              workspaceMode: 'share',
            },
            {
              name: 'worker-c',
              role: 'worker',
              model: 'Model',
              state: 'waiting',
              workspaceMode: 'inherit',
            },
            {
              name: 'worker-d',
              role: 'worker',
              model: 'Model',
              state: 'stopped',
              workspaceMode: 'unknown-mode',
            },
          ],
        }),
        swarm({
          conversationId: 'ended',
          sessionStatus: 'idle',
          activeCount: 2,
          waitingCount: 1,
          stoppedCount: 0,
          totalMembers: 3,
          updatedAt: NOW - 1_000,
          members: [],
        }),
        swarm({
          conversationId: 'ended-with-members',
          sessionStatus: 'idle',
          updatedAt: NOW - 1_500,
          members: [
            {
              name: 'idle-a',
              role: 'worker',
              model: 'Model',
              state: 'working',
              workspaceMode: 'branch',
            },
            {
              name: 'idle-b',
              role: 'worker',
              model: 'Model',
              state: 'stopped',
              workspaceMode: 'branch',
            },
          ],
        }),
        swarm({
          conversationId: 'unknown',
          sessionStatus: 'mystery',
          activeCount: 1,
          waitingCount: 0,
          totalMembers: 1,
          updatedAt: NOW - 2_000,
          members: [],
        }),
        swarm({
          conversationId: 'clamped',
          sessionStatus: 'waiting',
          planDone: 9,
          planTotal: 3,
          updatedAt: NOW - 3_000,
          members: [
            {
              name: 'unknown-member',
              role: 'mystery',
              model: 'Model',
              state: 'paused',
              workspaceMode: 'mystery',
            },
          ],
        }),
      ],
    }),
  );
  assert.ok(parsed);
  const projection = projectRunsSnapshot(parsed);
  const live = projection.swarms.find((item) => item.conversationId === 'live')!;
  assert.equal(live.lifecycle, 'live');
  assert.equal(live.activeCount, 2);
  assert.equal(live.waitingCount, 1);
  assert.equal(live.stoppedCount, 1);
  assert.equal(live.planDone, 4);
  assert.equal(live.planPercent, 100);
  assert.equal(live.hasActiveWorkers, true);
  assert.deepEqual(live.members.map((member) => member.name), [
    'worker-a',
    'worker-b',
    'worker-c',
    'worker-d',
  ]);
  assert.equal('completed' in live, false);

  const ended = projection.swarms.find((item) => item.conversationId === 'ended')!;
  assert.equal(ended.lifecycle, 'ended');
  assert.equal(ended.activeCount, 0);
  assert.equal(ended.waitingCount, 0);
  assert.equal(ended.stoppedCount, 3);
  assert.equal(ended.hasActiveWorkers, false);

  const endedWithMembers = projection.swarms.find(
    (item) => item.conversationId === 'ended-with-members',
  )!;
  assert.equal(endedWithMembers.lifecycle, 'ended');
  assert.equal(endedWithMembers.activeCount, 0);
  assert.equal(endedWithMembers.stoppedCount, 1);
  assert.equal(endedWithMembers.totalMembers, 2);

  const unknown = projection.swarms.find((item) => item.conversationId === 'unknown')!;
  assert.equal(unknown.lifecycle, 'unknown');
  assert.equal(unknown.activeCount, 0);
  assert.equal(unknown.hasActiveWorkers, false);

  const clamped = projection.swarms.find((item) => item.conversationId === 'clamped')!;
  assert.equal(clamped.planDone, 3);
  assert.equal(clamped.members[0]?.role, 'unknown');
  assert.equal(clamped.members[0]?.state, 'unknown');
  assert.equal(clamped.members[0]?.workspaceMode, 'unknown');
  assert.equal(clamped.unknownMemberCount, 1);
  assert.equal(swarmLifecycleTone('live'), 'accent');
  assert.equal(swarmLifecycleTone('unknown'), 'warning');
  assert.equal(swarmMemberStateTone('working'), 'accent');
  assert.equal(swarmMemberStateTone('unknown'), 'warning');
});

test('swarm status aliases and explicit truncation metadata stay non-destructive', () => {
  const parsed = parseRunsSnapshot(
    snapshot({
      tasks: [],
      delegations: [],
      swarms: [
        swarm({ conversationId: 'completed', sessionStatus: 'completed' }),
        swarm({ conversationId: 'failed', sessionStatus: 'failed' }),
        swarm({ conversationId: 'unknown', sessionStatus: 'outcome-unknown' }),
      ],
      truncated: true,
      omitted: { tasks: 1, delegations: 2, swarms: 3, members: 4 },
    }),
  );
  assert.ok(parsed);
  const projection = projectRunsSnapshot(parsed);
  assert.equal(
    projection.swarms.find((entry) => entry.conversationId === 'completed')?.sessionStatus,
    'idle',
  );
  assert.equal(
    projection.swarms.find((entry) => entry.conversationId === 'failed')?.sessionStatus,
    'error',
  );
  assert.equal(
    projection.swarms.find((entry) => entry.conversationId === 'unknown')?.sessionStatus,
    'unknown',
  );
  assert.equal(projection.truncated, true);
  assert.deepEqual(projection.omitted, {
    tasks: 1,
    delegations: 2,
    swarms: 3,
    members: 4,
  });
  assert.equal(
    parseRunsSnapshot(snapshot({ omitted: { tasks: -1, delegations: 0, swarms: 0, members: 0 } })),
    null,
  );
});

test('unsupported or unknown capability domains never surface projected content', () => {
  const parsed = parseRunsSnapshot(
    snapshot({
      capabilities: capabilities({
        tasks: 'unsupported',
        delegations: 'unknown',
        swarms: 'unsupported',
      }),
    }),
  );
  assert.ok(parsed);
  const projection = projectRunsSnapshot(parsed);
  assert.deepEqual(projection.tasks, []);
  assert.deepEqual(projection.delegations, []);
  assert.deepEqual(projection.swarms, []);
  assert.equal(projection.capabilities.tasks, 'unsupported');
  assert.equal(projection.capabilities.delegations, 'unknown');
  assert.equal(projection.capabilities.swarms, 'unsupported');
});

test('validation fails closed on secrets and absolute paths while unknown states stay readable', () => {
  assert.equal(
    parseRunsSnapshot(snapshot({ tasks: [task({ apiKey: 'secret' })] })),
    null,
  );
  assert.equal(
    parseRunsSnapshot(
      snapshot({ tasks: [task({ title: 'Read C:\\Users\\alice\\secret.txt' })] }),
    ),
    null,
  );
  assert.equal(
    parseRunsSnapshot(
      snapshot({
        tasks: [],
        delegations: [delegation({ summaryText: 'file:///tmp/leak' })],
        swarms: [],
      }),
    ),
    null,
  );
  assert.equal(
    parseRunsSnapshot(
      snapshot({
        tasks: [
          task({ id: 'task:duplicate' }),
          task({ id: 'task:duplicate', updatedAt: NOW - 1 }),
        ],
      }),
    ),
    null,
  );
  assert.equal(
    parseRunsSnapshot(snapshot({ tasks: [task({ id: 'task with spaces' })] })),
    null,
  );

  const unknown = parseRunsSnapshot(
    snapshot({
      tasks: [
        task({
          state: 'future_state',
          availability: 'degraded',
          sourceFreshness: 'eventual',
          allowedActions: ['retry', 'cancel_delegation_runtime'],
        }),
      ],
      delegations: [],
      swarms: [],
    }),
  );
  assert.ok(unknown);
  const projected = projectRunsSnapshot(unknown);
  assert.equal(projected.tasks[0]?.state, 'outcome_unknown');
  assert.equal(projected.tasks[0]?.availability, 'unknown');
  assert.equal(projected.tasks[0]?.sourceFreshness, 'unknown');
  assert.equal(projected.tasks[0]?.allowedActions.length, 0);

  const labels = {
    justNow: 'Just now',
    minutesAgo: '{value}m ago',
    hoursAgo: '{value}h ago',
    daysAgo: '{value}d ago',
  };
  assert.equal(formatRelativeTimestamp(NOW - 20_000, NOW, labels), 'Just now');
  assert.equal(formatRelativeTimestamp(NOW - 5 * 60_000, NOW, labels), '5m ago');
  assert.equal(formatRelativeTimestamp(NOW - 3 * 60 * 60_000, NOW, labels), '3h ago');
  assert.equal(formatRelativeTimestamp(NOW - 2 * 24 * 60 * 60_000, NOW, labels), '2d ago');
  assert.equal(formatRelativeTimestamp(NOW + 60_000, NOW, labels), 'Just now');
});
