import assert from 'node:assert/strict';
import test from 'node:test';
import { availableTaskActions } from '../src/features/runs/projection';
import { RunsController } from '../src/features/runs/runsController';
import {
  NOW,
  FakeRunsClient,
  capabilities,
  delegation,
  snapshot,
  swarm,
  task,
} from './runs-test-fixtures';

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('RunsController applies ordered events once and resyncs after a cursor gap', async () => {
  const client = new FakeRunsClient();
  client.snapshots.push(
    snapshot({
      sequence: 10,
      delegations: [],
      swarms: [],
      tasks: [task({ id: 'task:one', updatedAt: NOW - 1_000 })],
    }),
    snapshot({
      sequence: 20,
      delegations: [],
      swarms: [],
      tasks: [
        task({ id: 'task:one', updatedAt: NOW - 1_000 }),
        task({ id: 'task:two', updatedAt: NOW }),
      ],
    }),
  );
  const controller = new RunsController(client);
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, { epoch: 'epoch-1', sequence: 10 });
  assert.deepEqual(client.subscribeCursors, [{ epoch: 'epoch-1', sequence: 10 }]);

  client.onEvent?.({
    type: 'runs.task.upsert',
    epoch: 'epoch-1',
    sequence: 11,
    task: task({ id: 'task:two', updatedAt: NOW }),
  });
  assert.equal(controller.getState().cursor?.sequence, 11);
  assert.deepEqual(
    controller.getState().projection?.tasks.map((entry) => entry.id),
    ['task:two', 'task:one'],
  );
  const revision = controller.getState().revision;

  client.onEvent?.({
    type: 'runs.task.upsert',
    epoch: 'epoch-1',
    sequence: 11,
    task: task({ id: 'task:two', state: 'failed', updatedAt: NOW }),
  });
  assert.equal(controller.getState().revision, revision);
  assert.equal(
    controller.getState().projection?.tasks.find((entry) => entry.id === 'task:two')?.state,
    'running',
  );

  client.onEvent?.({
    type: 'runs.task.upsert',
    epoch: 'epoch-1',
    sequence: 13,
    task: task({ id: 'task:three', updatedAt: NOW - 2_000 }),
  });
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_gap');
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().cursor, { epoch: 'epoch-1', sequence: 20 });
  assert.deepEqual(client.fetchCalls, [
    null,
    { epoch: 'epoch-1', sequence: 11 },
  ]);
  assert.equal(client.subscriptionCloseCalls, 1);
  assert.deepEqual(
    controller.getState().projection?.tasks.map((entry) => entry.id),
    ['task:two', 'task:one'],
  );
  await controller.dispose();
});

test('RunsController keeps cached unknown outcomes offline and never exposes a retry action', async () => {
  const unknownTask = task({
    id: 'task:unknown',
    kind: 'delegation_run',
    state: 'outcome_unknown',
    updatedAt: NOW - 1_000,
    allowedActions: [
      {
        id: 'cancel_delegation_runtime',
        method: 'POST',
        path: '/api/delegations/x/runtime/y/cancel',
      },
    ],
  });
  const client = new FakeRunsClient();
  client.snapshots.push(
    snapshot({
      sequence: 4,
      capturedAt: NOW,
      tasks: [unknownTask],
      delegations: [],
      swarms: [],
    }),
    snapshot({
      sequence: 9,
      capturedAt: NOW + 1_000,
      tasks: [unknownTask],
      delegations: [],
      swarms: [],
    }),
  );
  const controller = new RunsController(client);
  await controller.start();
  const initial = controller.getState();
  assert.equal(initial.phase, 'ready');
  assert.equal(initial.projection?.tasks[0]?.state, 'outcome_unknown');
  assert.equal(
    availableTaskActions(initial.projection!.tasks[0]!, initial.projection!, initial.phase)
      .length,
    0,
  );

  client.onDisconnect?.();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().cached, true);
  assert.equal(controller.getState().cachedAt, NOW);
  assert.equal(controller.getState().projection?.tasks[0]?.id, 'task:unknown');

  await controller.reconnect();
  const recovered = controller.getState();
  assert.equal(recovered.phase, 'ready');
  assert.equal(recovered.cached, false);
  assert.deepEqual(recovered.cursor, { epoch: 'epoch-1', sequence: 9 });
  assert.deepEqual(client.fetchCalls.at(-1), { epoch: 'epoch-1', sequence: 4 });
  assert.equal(recovered.projection?.tasks[0]?.state, 'outcome_unknown');
  assert.equal(
    availableTaskActions(
      recovered.projection!.tasks[0]!,
      recovered.projection!,
      recovered.phase,
    ).length,
    0,
  );
  assert.equal(client.fetchCalls.length, 2);
  await controller.dispose();
});

test('RunsController distinguishes unsupported, unknown and non-authoritative empty capability states', async () => {
  const unsupportedClient = new FakeRunsClient();
  unsupportedClient.snapshots.push(
    snapshot({
      capabilities: capabilities({
        tasks: 'unsupported',
        delegations: 'unsupported',
        swarms: 'unsupported',
        cancelDelegation: 'unsupported',
      }),
      tasks: [],
      delegations: [],
      swarms: [],
    }),
  );
  const unsupported = new RunsController(unsupportedClient);
  await unsupported.start();
  assert.equal(unsupported.getState().phase, 'unsupported');
  assert.equal(unsupported.getState().projection, null);
  assert.equal(unsupportedClient.subscribeCursors.length, 0);
  await unsupported.dispose();

  const unknownClient = new FakeRunsClient();
  unknownClient.snapshots.push(
    snapshot({
      capabilities: capabilities({
        tasks: 'unknown',
        delegations: 'unknown',
        swarms: 'unknown',
        cancelDelegation: 'unknown',
      }),
      tasks: [],
      delegations: [],
      swarms: [],
    }),
  );
  const unknown = new RunsController(unknownClient);
  await unknown.start();
  assert.equal(unknown.getState().phase, 'unknown');
  assert.equal(unknown.getState().errorCode, 'capability_unknown');
  await unknown.dispose();

  const mixedClient = new FakeRunsClient();
  mixedClient.snapshots.push(
    snapshot({
      capabilities: capabilities({
        tasks: 'supported',
        delegations: 'unknown',
        swarms: 'unsupported',
      }),
      tasks: [],
      delegations: [],
      swarms: [],
    }),
  );
  const mixed = new RunsController(mixedClient);
  await mixed.start();
  assert.equal(mixed.getState().phase, 'ready');
  assert.equal(mixed.getState().projection?.capabilities.delegations, 'unknown');
  await mixed.dispose();

  const emptyClient = new FakeRunsClient();
  emptyClient.snapshots.push(
    snapshot({ tasks: [], delegations: [], swarms: [] }),
  );
  const empty = new RunsController(emptyClient);
  await empty.start();
  assert.equal(empty.getState().phase, 'empty');
  await empty.dispose();
});

test('RunsController makes permission, malformed and stale failures explicit', async () => {
  const deniedClient = new FakeRunsClient();
  deniedClient.snapshots.push(
    Object.assign(new Error('denied'), { code: 'permission_denied' }),
  );
  const denied = new RunsController(deniedClient);
  await denied.start();
  assert.equal(denied.getState().phase, 'permission-denied');
  assert.equal(denied.getState().projection, null);
  await denied.dispose();

  const malformedClient = new FakeRunsClient();
  malformedClient.snapshots.push({});
  const malformed = new RunsController(malformedClient);
  await malformed.start();
  assert.equal(malformed.getState().phase, 'error');
  assert.equal(malformed.getState().errorCode, 'malformed_snapshot');
  await malformed.dispose();

  const staleClient = new FakeRunsClient();
  staleClient.snapshots.push(snapshot({ capturedAt: NOW }), {});
  const stale = new RunsController(staleClient);
  await stale.start();
  await stale.refresh();
  assert.equal(stale.getState().phase, 'stale');
  assert.equal(stale.getState().cached, true);
  assert.equal(stale.getState().cachedAt, NOW);
  assert.equal(stale.getState().errorCode, 'malformed_snapshot');
  assert.equal(stale.getState().projection?.tasks.length, 1);
  await stale.dispose();
});

test('RunsController folds delegation and Swarm upserts without producing summary actions', async () => {
  const client = new FakeRunsClient();
  client.snapshots.push(
    snapshot({
      tasks: [],
      delegations: [],
      swarms: [],
      sequence: 0,
    }),
    snapshot({ sequence: 9, tasks: [], delegations: [], swarms: [] }),
  );
  const controller = new RunsController(client);
  await controller.start();
  assert.equal(controller.getState().phase, 'empty');

  client.onEvent?.({
    type: 'runs.delegation.upsert',
    epoch: 'epoch-1',
    sequence: 1,
    delegation: delegation({
      id: 'delegation-live',
      executionState: 'running',
      queueState: 'active',
      allowedActions: [
        {
          id: 'cancel_delegation_runtime',
          method: 'POST',
          path: '/api/delegations/delegation-live/runtime/exec/cancel',
        },
      ],
    }),
  });
  client.onEvent?.({
    type: 'runs.swarm.upsert',
    epoch: 'epoch-1',
    sequence: 2,
    swarm: swarm({ conversationId: 'swarm-live', sessionStatus: 'running' }),
  });
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().projection?.delegations[0]?.state, 'running');
  assert.equal(
    controller.getState().projection?.delegations[0]?.allowedActions.length,
    0,
  );
  assert.equal(controller.getState().projection?.swarms[0]?.lifecycle, 'live');

  client.onEvent?.({
    type: 'runs.task.upsert',
    epoch: 'epoch-other',
    sequence: 3,
    task: task({ id: 'task:bad-epoch' }),
  });
  assert.equal(controller.getState().phase, 'resyncing');
  assert.equal(controller.getState().errorCode, 'event_epoch_mismatch');
  await settle();
  assert.equal(controller.getState().phase, 'empty');
  assert.deepEqual(client.fetchCalls.at(-1), { epoch: 'epoch-1', sequence: 2 });
  await controller.dispose();
});

test('RunsController retains long deterministic task lists without inventing terminal outcomes', async () => {
  const many = Array.from({ length: 400 }, (_, index) =>
    task({
      id: `task:${String(index).padStart(3, '0')}`,
      state: index % 4 === 0 ? 'outcome_unknown' : index % 4 === 1 ? 'running' : index % 4 === 2 ? 'succeeded' : 'failed',
      updatedAt: NOW - index * 1_000,
    }),
  );
  const client = new FakeRunsClient();
  client.snapshots.push(snapshot({ tasks: many, delegations: [], swarms: [] }));
  const controller = new RunsController(client);
  await controller.start();
  const tasks = controller.getState().projection!.tasks;
  assert.equal(tasks.length, 400);
  assert.equal(tasks[0]?.id, 'task:000');
  assert.equal(tasks[0]?.state, 'outcome_unknown');
  assert.equal(tasks.at(-1)?.id, 'task:399');
  assert.equal(tasks.at(-1)?.state, 'failed');
  await controller.dispose();
});
