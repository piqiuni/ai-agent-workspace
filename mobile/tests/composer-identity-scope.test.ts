import assert from 'node:assert/strict';
import test from 'node:test';

import { ComposerController } from '../src/features/composer/composerController';
import {
  composerIdentityReuseKey,
  createComposerIdentityGuard,
} from '../src/features/composer/useRealComposer';
import {
  parseGatewayIdentity,
  type GatewayIdentity,
} from '../src/features/work/gatewayIdentity';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import {
  FakeComposerClient,
  FakeComposerPlatform,
  makeOperationId,
  makeSnapshot,
} from './composer-test-helpers';

function identity(
  deviceId: string,
  userScope: string,
  capabilityDigest = 'capability-1',
): GatewayIdentity {
  const parsed = parseGatewayIdentity({
    mode: 'real',
    gatewayId: 'gw:v1:same',
    connectionEpoch: 'epoch-1',
    capabilityDigest,
    deviceId,
    userScope,
  });
  assert.ok(parsed);
  return parsed;
}

test('composer controller identity reuse includes device and user scope', async () => {
  const original = identity('dev:v1:one', 'user-scope-a');
  const repaired = identity('dev:v1:two', 'user-scope-b');
  const reassigned = identity('dev:v1:one', 'user-scope-c');
  const changedGrant = identity(
    'dev:v1:one',
    'user-scope-a',
    'capability-2',
  );
  assert.equal(
    composerIdentityReuseKey(original),
    composerIdentityReuseKey(identity('dev:v1:one', 'user-scope-a')),
  );
  assert.notEqual(composerIdentityReuseKey(original), composerIdentityReuseKey(repaired));
  assert.notEqual(composerIdentityReuseKey(original), composerIdentityReuseKey(reassigned));
  assert.notEqual(composerIdentityReuseKey(original), composerIdentityReuseKey(changedGrant));

  const values = new Map<string, string>();
  const storage: SecureKeyValueStore = {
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
  const sessionId = 'sess:v1:identity-scope';
  const blockedOperationId = makeOperationId(81);
  await createComposerIdentityGuard(repaired, sessionId, storage).beginPending({
    operationId: blockedOperationId,
    method: 'sessions.send',
    target: sessionId,
    fingerprint: 'a'.repeat(64),
  });

  const originalClient = new FakeComposerClient();
  originalClient.snapshot = makeSnapshot({ sessionId });
  const originalController = new ComposerController(
    originalClient,
    new FakeComposerPlatform(),
    sessionId,
    { unknownWriteGuard: createComposerIdentityGuard(original, sessionId, storage) },
  );
  await originalController.start();
  assert.equal(originalController.getState().unknownOperationIds.length, 0);
  assert.equal(originalController.setDraft('still writable for original device'), true);
  await originalController.dispose();

  const repairedClient = new FakeComposerClient();
  repairedClient.snapshot = makeSnapshot({ sessionId });
  const repairedController = new ComposerController(
    repairedClient,
    new FakeComposerPlatform(),
    sessionId,
    { unknownWriteGuard: createComposerIdentityGuard(repaired, sessionId, storage) },
  );
  await repairedController.start();
  assert.equal(
    repairedController.getState().unknownOperationIds.includes(blockedOperationId),
    true,
  );
  assert.equal(repairedController.setDraft('must stay blocked after re-pair'), false);
  assert.equal(repairedController.getState().errorCode, 'unknown_write_blocked');
  assert.equal(await repairedController.send(), false);
  assert.equal(repairedClient.sendCalls.length, 0);
  await repairedController.dispose();
});
