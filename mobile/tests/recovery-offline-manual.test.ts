import assert from 'node:assert/strict';
import test from 'node:test';

import { ComposerController } from '../src/features/composer/composerController';
import { createOfflineDataController } from '../src/features/drafts';
import {
  FakeComposerClient,
  FakeComposerPlatform,
  makeOperationId,
  makeSnapshot,
} from './composer-test-helpers';
import {
  encryptedPolicy,
  MemoryEncryptedStorage,
  scope,
  TestClock,
} from './offline-test-helpers';

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('persisted offline draft stays local across restart and is sent only by an explicit manual intent', async () => {
  const storage = new MemoryEncryptedStorage();
  const clock = new TestClock(1_000);
  const offlineScope = scope();
  const limits = { maxEntries: 8, maxBytes: 16_384, maxAgeMs: 60_000 };
  const first = createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: limits,
  });
  const saved = await first.saveDraft({
    scope: offlineScope,
    draftId: 'session-offline-draft',
    target: { kind: 'session-reply', id: 'session-1' },
    body: 'manual only prompt',
  });

  const restarted = createOfflineDataController({
    policy: encryptedPolicy(storage),
    clock,
    cacheLimits: limits,
  });
  const view = await restarted.browse(offlineScope);
  assert.equal(view.readOnly, true);
  assert.equal(view.writeAuthority, 'none');
  assert.equal(view.drafts[0]?.body, saved.body);
  assert.equal('send' in restarted, false);

  let operation = 100;
  const client = new FakeComposerClient();
  client.snapshot = makeSnapshot({ sessionId: 'sess:v1:offline-manual' });
  const controller = new ComposerController(
    client,
    new FakeComposerPlatform(),
    'sess:v1:offline-manual',
    {
      connection: 'offline',
      createOperationId: () => makeOperationId(++operation),
    },
  );
  await controller.start();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.setDraft(view.drafts[0]!.body), true);
  assert.equal(await controller.send(), false);
  assert.equal(client.sendCalls.length, 0);

  controller.setConnectionState('ready');
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().draft, 'manual only prompt');
  assert.equal(client.sendCalls.length, 0);

  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 1);
  await controller.dispose();
});
