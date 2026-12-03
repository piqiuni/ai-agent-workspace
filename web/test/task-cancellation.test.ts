import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { DelegationRuntimeResponse, TaskItem } from '../src/lib/api';
import {
  cancelTaskRuntime,
  taskRuntimeCancelTarget,
  type TaskCancelDependencies,
} from '../src/lib/taskCancellation';
import { translate } from '../src/i18n/store';
import type { Translator } from '../src/i18n/store';

Object.assign(globalThis, { React });
const { TaskStopConfirm } = await import('../src/views/TasksDialog');

const tEn: Translator['t'] = (key, vars) => translate('en-US', key, vars);

function task(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task:v1:delegation_run:fixture',
    kind: 'delegation_run',
    state: 'running',
    availability: 'reachable',
    provider: 'codex',
    hostId: 'host-a',
    hostName: 'Build box',
    nativeId: 'native-1',
    title: 'Release verification',
    updatedAt: 1_700_000_000_000,
    source: 'delegation_runtime',
    sourceFreshness: 'live',
    allowedActions: [
      {
        id: 'cancel_delegation_runtime',
        method: 'POST',
        path: '/api/delegations/delegation%201/runtime/execution%2F2/cancel',
      },
    ],
    ...overrides,
  };
}

function runtimeResponse(
  state: string,
  errorCode: string | null = null,
): DelegationRuntimeResponse {
  return {
    execution: {
      executionId: 'execution/2',
      delegationId: 'delegation 1',
      providerId: 'codex',
      hostId: 'host-a',
      workspaceId: 'workspace-a',
      state,
      revision: 1,
      cancelEpoch: 1,
      nativeRunId: 'native-1',
      adapterVersion: 'fixture-v1',
      result: null,
      errorCode,
      error: null,
      startedAt: 1,
      endedAt: null,
      createdAt: 1,
      updatedAt: 2,
    },
  } as DelegationRuntimeResponse;
}

test('Stop is gated to a reachable running delegation with a server-listed action', () => {
  assert.deepEqual(taskRuntimeCancelTarget(task()), {
    delegationId: 'delegation 1',
    executionId: 'execution/2',
  });
  for (const denied of [
    task({ kind: 'turn', source: 'turn_activity' }),
    task({ state: 'queued' }),
    task({ state: 'failed' }),
    task({ state: 'stopped' }),
    task({ state: 'outcome_unknown' }),
    task({ availability: 'offline' }),
    task({ availability: 'unknown' }),
    task({ allowedActions: [] }),
    task({
      allowedActions: [
        { id: 'retry', method: 'POST', path: '/api/tasks/retry' } as never,
      ],
    }),
  ]) {
    assert.equal(taskRuntimeCancelTarget(denied), null);
  }
});

test('failed, stopped, unknown, and offline rows expose no retry or cancel action', () => {
  for (const state of ['failed', 'stopped', 'outcome_unknown'] as const) {
    const row = task({ state, availability: 'offline', allowedActions: [] });
    assert.equal(taskRuntimeCancelTarget(row), null);
    assert.equal(row.allowedActions.some((action) => String(action.id) === 'retry'), false);
  }
  const running = task();
  assert.deepEqual(taskRuntimeCancelTarget(running), {
    delegationId: 'delegation 1',
    executionId: 'execution/2',
  });
});

test('a non-allowed row performs no write and no refresh', async () => {
  let writes = 0;
  let refreshes = 0;
  const dependencies: TaskCancelDependencies = {
    async cancelDelegationRuntime() {
      writes += 1;
      return runtimeResponse('cancel_requested');
    },
    refreshTasks() {
      refreshes += 1;
    },
  };

  const result = await cancelTaskRuntime(task({ availability: 'offline' }), dependencies);

  assert.equal(result, null);
  assert.equal(writes, 0);
  assert.equal(refreshes, 0);
});

test('explicit cancellation sends the path IDs, refreshes, and projects accepted', async () => {
  const calls: string[] = [];
  let refreshes = 0;
  const result = await cancelTaskRuntime(task(), {
    async cancelDelegationRuntime(delegationId, executionId) {
      calls.push(`${delegationId}/${executionId}`);
      return runtimeResponse('cancel_requested');
    },
    refreshTasks() {
      refreshes += 1;
    },
  });

  assert.deepEqual(calls, ['delegation 1/execution/2']);
  assert.equal(refreshes, 1);
  assert.equal(result?.outcome, 'accepted');
});

test('a server outcome_unknown response stays unknown after refresh', async () => {
  let refreshed = false;
  const result = await cancelTaskRuntime(task(), {
    async cancelDelegationRuntime() {
      return runtimeResponse('outcome_unknown', 'cancel_outcome_unknown');
    },
    async refreshTasks() {
      refreshed = true;
    },
  });

  assert.equal(refreshed, true);
  assert.equal(result?.outcome, 'outcome_unknown');
  assert.equal(result?.providerCode, 'cancel_outcome_unknown');
});

test('a rejected write surfaces the server message and still refreshes', async () => {
  let refreshed = false;
  const result = await cancelTaskRuntime(task(), {
    async cancelDelegationRuntime() {
      throw new Error('runtime execution is already succeeded');
    },
    async refreshTasks() {
      refreshed = true;
    },
  });

  assert.equal(refreshed, true);
  assert.equal(result?.outcome, 'rejected');
  assert.equal(result?.message, 'runtime execution is already succeeded');
});

test('the confirmation dialog defaults focus to Keep running and disables Stop while pending', () => {
  const idle = renderToStaticMarkup(
    createElement(TaskStopConfirm, {
      task: task(),
      t: tEn,
      busy: false,
      onClose: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(idle, /role="alertdialog"/);
  assert.match(idle, /data-confirm-default="true"/);
  assert.match(idle, />Keep running</);
  assert.ok(idle.indexOf('data-confirm-default') < idle.indexOf('Keep running'));

  const pending = renderToStaticMarkup(
    createElement(TaskStopConfirm, {
      task: task(),
      t: tEn,
      busy: true,
      onClose: () => {},
      onConfirm: () => {},
    }),
  );
  assert.match(pending, /disabled=""/);
  assert.match(pending, />Stopping</);
});
