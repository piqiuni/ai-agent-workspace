import assert from 'node:assert/strict';
import test from 'node:test';

import { ComposerController } from '../src/features/composer/composerController';
import {
  FakeComposerClient,
  FakeComposerPlatform,
  makeOperationId,
  makeSnapshot,
} from './composer-test-helpers';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('route switch clears the old Composer snapshot and keeps writes blocked until refresh completes', async () => {
  const sessionId = 'sess:v1:route-switch';
  const client = new FakeComposerClient();
  const platform = new FakeComposerPlatform();
  const initial = makeSnapshot({ sessionId, sessionState: 'idle' });
  const fresh = makeSnapshot({ sessionId, sessionState: 'idle', modelId: 'fresh-model' });
  client.snapshot = initial;
  const routeGate = deferred<typeof fresh>();
  const refreshGate = deferred<typeof fresh>();
  let loadCount = 0;
  client.loadHandler = async () => {
    loadCount += 1;
    if (loadCount === 1) return initial;
    if (loadCount === 2) return routeGate.promise;
    return refreshGate.promise;
  };
  let operation = 0;
  const controller = new ComposerController(client, platform, sessionId, {
    connection: 'ready',
    createOperationId: () => makeOperationId(++operation),
  });
  await controller.start();
  assert.equal(controller.setDraft('preserve across route switch'), true);

  controller.setConnectionState('offline');
  const reconnecting = controller.retryConnection();
  assert.equal(controller.getState().phase, 'loading');
  assert.equal(controller.getState().snapshot, null);
  assert.equal(await controller.send(), false);
  assert.equal(client.sendCalls.length, 0);

  routeGate.resolve(fresh);
  assert.equal(await reconnecting, true);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().snapshot?.modelId, 'fresh-model');
  assert.equal(controller.getState().draft, 'preserve across route switch');

  controller.setDraft('explicit new intent');
  const refreshing = controller.refreshSession();
  assert.equal(controller.getState().refreshing, true);
  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'session_unavailable');
  assert.equal(client.sendCalls.length, 0);
  refreshGate.resolve(fresh);
  assert.equal(await refreshing, true);
  assert.equal(controller.getState().refreshing, false);
  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 1);
  await controller.dispose();
});
