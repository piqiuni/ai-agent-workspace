import assert from 'node:assert/strict';
import test from 'node:test';

import { ComposerController } from '../src/features/composer/composerController';
import {
  createPersistentUnknownWriteGuard,
  type ComposerUnknownWriteGuard,
  type UnknownWriteGuardScope,
} from '../src/features/composer/unknownWriteGuard';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import {
  acceptedReceipt,
  deferred,
  FakeComposerClient,
  FakeComposerPlatform,
  makeOperationId,
  makeSnapshot,
} from './composer-test-helpers';

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function memoryStorage(): SecureKeyValueStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key) {
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async deleteItem(key) {
      values.delete(key);
    },
  };
}

function storedEntries(values: Map<string, string>, prefix: string): unknown[] {
  const value = [...values.entries()].find(([key]) => key.startsWith(prefix))?.[1];
  return value ? (JSON.parse(value) as unknown[]) : [];
}

function fixture(seed: number) {
  const storage = memoryStorage();
  const suffix = `pending-journal-${seed}`;
  const sessionId = `sess:v1:${suffix}`;
  const scope: UnknownWriteGuardScope = {
    gatewayId: `gw:v1:${suffix}`,
    deviceId: `dev:v1:${suffix}`,
    userScope: `user-scope-${suffix}`,
    sessionId,
  };
  const client = new FakeComposerClient();
  client.snapshot = makeSnapshot({ sessionId });
  let operationCounter = seed;
  const controller = new ComposerController(
    client,
    new FakeComposerPlatform(),
    sessionId,
    {
      createOperationId: () => makeOperationId(++operationCounter),
      unknownWriteGuard: createPersistentUnknownWriteGuard(scope, { storage }),
    },
  );
  return { storage, sessionId, scope, client, controller };
}

test('pending journal is durable before dispatch and blocks after unmount', async () => {
  const first = fixture(100);
  await first.controller.start();
  const response = deferred<ReturnType<typeof acceptedReceipt>>();
  let persistedBeforeDispatch = false;
  first.client.sendHandler = () => {
    persistedBeforeDispatch =
      storedEntries(first.storage.values, 'sovrel.composer.pending-writes.v1.').length === 1;
    return response.promise;
  };
  assert.equal(first.controller.setDraft('persist before dispatch'), true);
  const sending = first.controller.send();
  await settle();

  const pending = storedEntries(
    first.storage.values,
    'sovrel.composer.pending-writes.v1.',
  );
  assert.equal(pending.length, 1);
  assert.deepEqual(Object.keys(pending[0] as object).sort(), [
    'fingerprint',
    'method',
    'operationId',
    'target',
  ]);
  assert.deepEqual(
    { ...(pending[0] as Record<string, unknown>), fingerprint: 'redacted' },
    {
      operationId: makeOperationId(101),
      method: 'sessions.send',
      target: first.sessionId,
      fingerprint: 'redacted',
    },
  );
  assert.match(String((pending[0] as Record<string, unknown>).fingerprint), /^[0-9a-f]{64}$/);
  assert.equal(first.client.sendCalls.length, 1);
  assert.equal(persistedBeforeDispatch, true);

  await first.controller.dispose();
  response.resolve(acceptedReceipt(makeOperationId(101)));
  assert.equal(await sending, false);
  assert.equal(
    storedEntries(first.storage.values, 'sovrel.composer.pending-writes.v1.').length,
    1,
  );

  const remountClient = new FakeComposerClient();
  remountClient.snapshot = makeSnapshot({ sessionId: first.sessionId });
  const remount = new ComposerController(
    remountClient,
    new FakeComposerPlatform(),
    first.sessionId,
    {
      unknownWriteGuard: createPersistentUnknownWriteGuard(first.scope, {
        storage: first.storage,
      }),
    },
  );
  await remount.start();
  assert.equal(
    remount.getState().unknownOperationIds.includes(makeOperationId(101)),
    true,
  );
  assert.equal(remount.setDraft('blocked after remount'), false);
  assert.equal(remount.getState().errorCode, 'unknown_write_blocked');
  assert.equal(await remount.send(), false);
  assert.equal(remountClient.sendCalls.length, 0);
  await remount.dispose();
});

test('unmount while persisting the pending journal never dispatches', async () => {
  const setup = fixture(110);
  const storage = setup.storage;
  const baseGuard = createPersistentUnknownWriteGuard(setup.scope, { storage });
  const beginGate = deferred<void>();
  let journalStarted = false;
  const delayedGuard: ComposerUnknownWriteGuard = {
    ...baseGuard,
    async beginPending(operation) {
      journalStarted = true;
      await beginGate.promise;
      await baseGuard.beginPending(operation);
    },
  };
  const client = new FakeComposerClient();
  client.snapshot = makeSnapshot({ sessionId: setup.sessionId });
  const controller = new ComposerController(
    client,
    new FakeComposerPlatform(),
    setup.sessionId,
    {
      createOperationId: () => makeOperationId(111),
      unknownWriteGuard: delayedGuard,
    },
  );
  await controller.start();
  controller.setDraft('abort before dispatch');
  const sending = controller.send();
  await settle();
  assert.equal(journalStarted, true);
  assert.equal(client.sendCalls.length, 0);
  await controller.dispose();
  beginGate.resolve();
  assert.equal(await sending, false);
  assert.equal(client.sendCalls.length, 0);
  assert.equal(storedEntries(storage.values, 'sovrel.composer.pending-writes.v1.').length, 0);
});

test('pending-crash reload keeps the operation blocked until authoritative status resolves', async () => {
  const crashed = fixture(120);
  await crashed.controller.start();
  const response = deferred<ReturnType<typeof acceptedReceipt>>();
  crashed.client.sendHandler = () => response.promise;
  crashed.controller.setDraft('crash while awaiting receipt');
  const sending = crashed.controller.send();
  await settle();
  assert.equal(crashed.client.sendCalls.length, 1);

  const restartedClient = new FakeComposerClient();
  restartedClient.snapshot = makeSnapshot({ sessionId: crashed.sessionId });
  restartedClient.resolveOperationHandler = async (input) => ({
    operationId: input.operationId,
    state: 'outcome_unknown',
    errorCode: 'operation_outcome_unknown',
  });
  const restarted = new ComposerController(
    restartedClient,
    new FakeComposerPlatform(),
    crashed.sessionId,
    {
      unknownWriteGuard: createPersistentUnknownWriteGuard(crashed.scope, {
        storage: crashed.storage,
      }),
    },
  );
  await restarted.start();
  assert.equal(
    restarted.getState().unknownOperationIds.includes(makeOperationId(121)),
    true,
  );
  assert.equal(restarted.setDraft('blocked while unresolved'), false);
  assert.equal(await restarted.send(), false);
  assert.equal(restartedClient.sendCalls.length, 0);

  restartedClient.resolveOperationHandler = async (input) => ({
    operationId: input.operationId,
    state: 'accepted',
    errorCode: null,
  });
  assert.equal(await restarted.refreshSession(), true);
  assert.equal(restarted.getState().unknownOperationIds.length, 0);
  assert.equal(restarted.getState().snapshot?.sessionState, 'running');
  assert.equal(restarted.setDraft('fresh send must wait for running turn'), true);
  assert.equal(await restarted.send(), false);
  assert.equal(restarted.getState().errorCode, 'session_running');
  assert.equal(restartedClient.sendCalls.length, 0);
  assert.equal(
    storedEntries(crashed.storage.values, 'sovrel.composer.pending-writes.v1.').length,
    0,
  );

  await restarted.dispose();
  await crashed.controller.dispose();
  response.resolve(acceptedReceipt(makeOperationId(121)));
  assert.equal(await sending, false);
});
