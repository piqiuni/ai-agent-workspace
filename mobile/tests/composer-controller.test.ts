import assert from 'node:assert/strict';
import test from 'node:test';
import { ComposerController } from '../src/features/composer/composerController';
import { ComposerOperationIdAllocator } from '../src/features/composer/composerOperationIds';
import {
  validateComposerSnapshot,
  validateOperationReceipt,
} from '../src/features/composer/composerValidation';
import { createFixtureComposerGateway } from '../src/features/composer/fixtureGateway';
import { createFixtureComposerPlatform } from '../src/features/composer/fixturePlatform';
import {
  createPersistentUnknownWriteGuard,
  type UnknownWriteGuardScope,
} from '../src/features/composer/unknownWriteGuard';
import { ComposerGatewayError } from '../src/features/composer/types';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';
import { demoData } from '../src/fixtures/demoData';
import {
  isMobileOperationId,
  setMobileOperationUuidSource,
} from '../src/shared/mobileOperationIds';
import {
  acceptedReceipt,
  deferred,
  FakeComposerClient,
  FakeComposerPlatform,
  makeOperationId,
  makeSnapshot,
  mediaToken,
  pickedImage,
} from './composer-test-helpers';

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function setup(
  snapshot = makeSnapshot(),
  connection: 'ready' | 'loading' | 'offline' | 'error' = 'ready',
) {
  const client = new FakeComposerClient();
  client.snapshot = snapshot;
  const platform = new FakeComposerPlatform();
  let operationCounter = 0;
  let localCounter = 0;
  const controller = new ComposerController(client, platform, snapshot.sessionId, {
    connection,
    createOperationId: () => makeOperationId(++operationCounter),
    createLocalId: () => `local-${++localCounter}`,
  });
  return { client, platform, controller };
}

test('composer selects only available model and permission options without losing the draft', async () => {
  const { controller } = setup();
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().selectedModelId, 'model-a');
  assert.equal(controller.getState().selectedPermissionId, 'perm-read');
  assert.equal(controller.setDraft('keep / @file intact'), true);
  assert.equal(controller.selectModel('model-off'), false);
  assert.equal(controller.selectModel('missing'), false);
  assert.equal(controller.selectModel('model-b'), true);
  assert.equal(controller.selectPermission('perm-work'), true);
  assert.equal(controller.getState().draft, 'keep / @file intact');
  assert.equal(controller.getState().selectedModelId, 'model-b');
  assert.equal(controller.getState().selectedPermissionId, 'perm-work');
  await controller.dispose();

  const disabled = setup(
    makeSnapshot({
      capabilities: {
        send: 'supported',
        interrupt: 'supported',
        cancelPending: 'supported',
        attachments: 'supported',
        voice: 'supported',
        modelSelection: 'unsupported',
        permissionSelection: 'unknown',
      },
    }),
  );
  await disabled.controller.start();
  assert.equal(disabled.controller.getState().selectedModelId, null);
  assert.equal(disabled.controller.getState().selectedPermissionId, null);
  assert.equal(disabled.controller.setDraft('draft'), true);
  assert.equal(disabled.controller.selectModel('model-b'), false);
  assert.equal(disabled.controller.selectPermission('perm-work'), false);
  assert.equal(disabled.controller.getState().draft, 'draft');
  await disabled.controller.dispose();
});

test('composer rejects snapshots and receipts with secrets, paths, or unsafe retry flags', () => {
  const valid = makeSnapshot();
  assert.notEqual(validateComposerSnapshot(valid), null);
  assert.equal(
    validateComposerSnapshot({ ...valid, apiKey: 'should-not-enter-state' }),
    null,
  );
  assert.equal(
    validateComposerSnapshot({ ...valid, providerLabel: 'C:\\Users\\admin\\project' }),
    null,
  );
  assert.equal(
    validateComposerSnapshot({
      ...valid,
      limits: { ...valid.limits, maxAttachments: 99 },
    }),
    null,
  );
  const safeOperationId = makeOperationId(10);
  const receipt = acceptedReceipt(safeOperationId);
  assert.notEqual(validateOperationReceipt(receipt, { operationId: safeOperationId }), null);
  assert.equal(
    validateOperationReceipt(
      { ...receipt, safeToResendSameOperationId: true },
      { operationId: safeOperationId },
    ),
    null,
  );
  assert.equal(validateOperationReceipt(receipt, { operationId: makeOperationId(11) }), null);
});

test('unknown capabilities fail closed for send, interrupt, attachments, and voice', async () => {
  const snapshot = makeSnapshot({
    sessionState: 'running',
    capabilities: {
      send: 'unknown',
      interrupt: 'unknown',
      cancelPending: 'unknown',
      attachments: 'unknown',
      voice: 'unknown',
      modelSelection: 'unknown',
      permissionSelection: 'unknown',
    },
  });
  const { client, platform, controller } = setup(snapshot);
  await controller.start();
  assert.equal(controller.setDraft('blocked'), true);
  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'capability_unknown');
  assert.equal(await controller.interrupt(), false);
  assert.equal(controller.getState().errorCode, 'capability_unknown');
  assert.equal(await controller.pickAttachments(), false);
  assert.equal(controller.getState().errorCode, 'capability_unknown');
  assert.equal(await controller.startVoice(), false);
  assert.equal(controller.getState().errorCode, 'capability_unknown');
  assert.equal(client.sendCalls.length, 0);
  assert.equal(client.interruptCalls.length, 0);
  assert.equal(platform.pickCalls.length, 0);
  assert.equal(platform.startRecordingCalls.length, 0);
  await controller.dispose();
});

test('composer sends exact text with opaque attachment ids and clears input on acceptance', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(await controller.attachPickedAttachments([pickedImage()]), true);
  assert.equal(
    controller.setDraft('  / @file exact input\nwith indentation  '),
    true,
  );
  assert.equal(controller.selectModel('model-b'), true);
  assert.equal(controller.selectPermission('perm-work'), true);
  assert.equal(await controller.send(), true);

  assert.equal(client.sendCalls.length, 1);
  const sent = client.sendCalls[0]!;
  assert.deepEqual(Object.keys(sent).sort(), [
    'attachmentIds',
    'modelId',
    'operationId',
    'permissionId',
    'sessionId',
    'text',
  ]);
  assert.equal(sent.operationId, makeOperationId(1));
  assert.equal(sent.sessionId, 'session-test');
  assert.equal(sent.text, '  / @file exact input\nwith indentation  ');
  assert.deepEqual(sent.attachmentIds, [mediaToken(1)]);
  assert.equal(sent.modelId, 'model-b');
  assert.equal(sent.permissionId, 'perm-work');
  const serialized = JSON.stringify(sent);
  for (const forbidden of ['sourceToken', 'photo.png', 'pick-token', 'file://', 'localUri']) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.equal(controller.getState().draft, '');
  assert.deepEqual(controller.getState().attachments, []);
  assert.equal(controller.getState().operation.state, 'accepted');
  assert.equal(controller.getState().snapshot?.sessionState, 'running');

  assert.equal(controller.setDraft('next'), true);
  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'session_running');
  assert.equal(client.sendCalls.length, 1);
  await controller.dispose();
});

test('rejected send keeps draft and attachments and allows only an explicit new operation id', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(await controller.attachPickedAttachments([pickedImage()]), true);
  assert.equal(controller.setDraft('keep this task'), true);
  client.sendHandler = async (input) => ({
    operationId: input.operationId,
    state: 'rejected',
    errorCode: 'session_busy',
    safeToResendSameOperationId: false,
  });

  assert.equal(await controller.send(), false);
  assert.equal(client.sendCalls.length, 1);
  assert.equal(controller.getState().operation.state, 'rejected');
  assert.equal(controller.getState().operation.errorCode, 'session_running');
  assert.equal(controller.getState().draft, 'keep this task');
  assert.equal(controller.getState().attachments[0]?.uploadState, 'ready');
  assert.equal(controller.getState().unknownOperationIds.length, 0);

  client.sendHandler = async (input) => acceptedReceipt(input.operationId);
  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 2);
  assert.equal(client.sendCalls[0]?.operationId, makeOperationId(1));
  assert.equal(client.sendCalls[1]?.operationId, makeOperationId(2));
  assert.equal(controller.getState().draft, '');
  await controller.dispose();
});

test('ambiguous send and malformed receipts become outcome unknown and never auto retry', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('important draft'), true);
  client.sendHandler = async () => {
    throw new Error('transport closed after dispatch');
  };

  assert.equal(await controller.send(), false);
  assert.equal(client.sendCalls.length, 1);
  assert.equal(controller.getState().operation.state, 'outcome_unknown');
  assert.equal(controller.getState().errorCode, 'operation_outcome_unknown');
  assert.equal(controller.getState().draft, 'important draft');
  assert.deepEqual(controller.getState().unknownOperationIds, [makeOperationId(1)]);

  assert.equal(await controller.send(), false);
  assert.equal(await controller.interrupt(), false);
  assert.equal(controller.setDraft('must not edit'), false);
  assert.equal(client.sendCalls.length, 1);
  assert.equal(client.interruptCalls.length, 0);
  assert.equal(controller.getState().draft, 'important draft');

  controller.setConnectionState('offline');
  controller.setConnectionState('ready');
  await controller.refreshSession();
  await settle();
  assert.equal(client.sendCalls.length, 1);
  assert.equal(controller.getState().operation.state, 'outcome_unknown');
  assert.equal(controller.getState().unknownOperationIds.length, 1);
  await controller.dispose();

  const invalid = setup();
  await invalid.controller.start();
  invalid.controller.setDraft('bad receipt');
  invalid.client.sendHandler = async () => acceptedReceipt('wrong-operation');
  assert.equal(await invalid.controller.send(), false);
  assert.equal(invalid.controller.getState().operation.state, 'outcome_unknown');
  assert.equal(invalid.controller.getState().errorCode, 'operation_receipt_invalid');
  assert.equal(invalid.client.sendCalls.length, 1);
  await invalid.controller.dispose();
});

test('offline mode keeps a local draft without queueing and never auto-sends after reconnect', async () => {
  const { client, platform, controller } = setup(makeSnapshot(), 'offline');
  await controller.start();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.setDraft('offline local draft'), true);
  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'offline_no_queue');
  assert.equal(controller.getState().draft, 'offline local draft');
  assert.equal(client.sendCalls.length, 0);
  assert.equal(await controller.pickAttachments('image'), false);
  assert.equal(platform.pickCalls.length, 0);
  assert.equal(await controller.startVoice(), false);
  assert.equal(platform.startRecordingCalls.length, 0);

  controller.setConnectionState('ready');
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().draft, 'offline local draft');
  assert.equal(client.sendCalls.length, 0);

  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 1);
  await controller.dispose();
});

test('canceling a pending send before dispatch preserves draft and ignores the late receipt', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(await controller.attachPickedAttachments([pickedImage()]), true);
  assert.equal(controller.setDraft('cancel this dispatch'), true);
  const pending = deferred<ReturnType<typeof acceptedReceipt>>();
  client.sendHandler = () => pending.promise;

  const sending = controller.send();
  await settle();
  assert.equal(controller.getState().operation.kind, 'send');
  assert.equal(controller.getState().operation.state, 'awaiting_receipt');
  assert.equal(await controller.cancelPendingOperation(), true);
  assert.equal(client.cancelCalls.length, 1);
  assert.equal(client.cancelCalls[0]?.operationId, makeOperationId(1));
  assert.equal(controller.getState().operation.state, 'canceled');
  assert.equal(controller.getState().draft, 'cancel this dispatch');
  assert.equal(controller.getState().attachments[0]?.uploadState, 'ready');

  pending.resolve(acceptedReceipt(makeOperationId(1)));
  assert.equal(await sending, false);
  assert.equal(controller.getState().operation.state, 'canceled');
  assert.equal(controller.getState().draft, 'cancel this dispatch');
  assert.equal(client.sendCalls.length, 1);

  client.sendHandler = async (input) => acceptedReceipt(input.operationId);
  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 2);
  assert.equal(client.sendCalls[1]?.operationId, makeOperationId(2));
  await controller.dispose();
});

test('not-cancelable sends stay pending until the authoritative receipt settles', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('still in flight'), true);
  const pending = deferred<ReturnType<typeof acceptedReceipt>>();
  client.sendHandler = () => pending.promise;
  client.cancelHandler = async (input) => ({
    operationId: input.operationId,
    state: 'not_cancelable',
    errorCode: 'already_dispatched',
  });

  const sending = controller.send();
  await settle();
  assert.equal(await controller.cancelPendingOperation(), false);
  assert.equal(controller.getState().operation.state, 'awaiting_receipt');
  assert.equal(controller.getState().errorCode, 'cancel_not_allowed');
  assert.equal(controller.getState().draft, 'still in flight');

  pending.resolve(acceptedReceipt(makeOperationId(1)));
  assert.equal(await sending, true);
  assert.equal(controller.getState().operation.state, 'accepted');
  assert.equal(controller.getState().draft, '');
  await controller.dispose();
});

test('cancel transport failure becomes unknown and pending interrupts can be canceled before dispatch', async () => {
  const sendCase = setup();
  await sendCase.controller.start();
  assert.equal(sendCase.controller.setDraft('cancel failure'), true);
  const sendPending = deferred<ReturnType<typeof acceptedReceipt>>();
  sendCase.client.sendHandler = () => sendPending.promise;
  sendCase.client.cancelHandler = async () => {
    throw new Error('cancel channel lost');
  };
  const sending = sendCase.controller.send();
  await settle();
  assert.equal(await sendCase.controller.cancelPendingOperation(), false);
  assert.equal(sendCase.controller.getState().operation.state, 'outcome_unknown');
  assert.equal(sendCase.controller.getState().errorCode, 'operation_outcome_unknown');
  assert.equal(sendCase.controller.getState().draft, 'cancel failure');
  assert.equal(sendCase.client.sendCalls.length, 1);
  assert.equal(sendCase.client.cancelCalls.length, 1);
  sendPending.resolve(acceptedReceipt(makeOperationId(1)));
  assert.equal(await sending, false);
  assert.equal(sendCase.client.sendCalls.length, 1);
  await sendCase.controller.dispose();

  const interruptCase = setup(makeSnapshot({ sessionState: 'running' }));
  await interruptCase.controller.start();
  const interruptPending = deferred<ReturnType<typeof acceptedReceipt>>();
  interruptCase.client.interruptHandler = () => interruptPending.promise;
  const interrupting = interruptCase.controller.interrupt();
  await settle();
  assert.equal(await interruptCase.controller.cancelPendingOperation(), true);
  assert.equal(interruptCase.client.cancelCalls[0]?.kind, 'interrupt');
  assert.equal(interruptCase.controller.getState().operation.state, 'canceled');
  interruptPending.resolve(acceptedReceipt(makeOperationId(1)));
  assert.equal(await interrupting, false);
  assert.equal(interruptCase.controller.getState().operation.state, 'canceled');
  assert.equal(interruptCase.client.interruptCalls.length, 1);
  await interruptCase.controller.dispose();
});

test('connection loss converts an in-flight write to unknown and reconnect never replays it', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('do not replay'), true);
  const pending = deferred<ReturnType<typeof acceptedReceipt>>();
  client.sendHandler = () => pending.promise;

  const sending = controller.send();
  await settle();
  controller.setConnectionState('offline');
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().operation.state, 'outcome_unknown');
  assert.equal(controller.getState().draft, 'do not replay');
  assert.deepEqual(controller.getState().unknownOperationIds, [makeOperationId(1)]);

  pending.resolve(acceptedReceipt(makeOperationId(1)));
  assert.equal(await sending, false);
  controller.setConnectionState('ready');
  await settle();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().operation.state, 'outcome_unknown');
  assert.equal(client.sendCalls.length, 1);
  assert.equal(controller.getState().draft, 'do not replay');
  await controller.dispose();
});

test('a failed refresh clears the stale snapshot and keeps writes closed', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('stale snapshot draft'), true);
  client.loadHandler = async () => {
    throw new Error('snapshot unavailable');
  };
  assert.equal(await controller.refreshSession(), false);
  assert.equal(controller.getState().snapshot, null);
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'snapshot_invalid');
  assert.equal(controller.getState().draft, 'stale snapshot draft');
  assert.equal(await controller.send(), false);
  assert.equal(client.sendCalls.length, 0);
  controller.setConnectionState('offline');
  controller.setConnectionState('ready');
  assert.equal(controller.getState().phase, 'loading');
  assert.equal(await controller.send(), false);
  assert.equal(client.sendCalls.length, 0);
  await controller.dispose();
});

test('interrupt is an explicit operation with rejected and unknown states and no automatic retry', async () => {
  const { client, controller } = setup(makeSnapshot({ sessionState: 'running' }));
  await controller.start();
  assert.equal(controller.setDraft('draft survives interrupt'), true);
  assert.equal(await controller.interrupt(), true);
  assert.equal(client.interruptCalls.length, 1);
  assert.equal(client.interruptCalls[0]?.operationId, makeOperationId(1));
  assert.equal(controller.getState().operation.kind, 'interrupt');
  assert.equal(controller.getState().operation.state, 'accepted');
  assert.equal(controller.getState().draft, 'draft survives interrupt');
  assert.equal(await controller.interrupt(), false);
  assert.equal(client.interruptCalls.length, 1);

  client.snapshot = makeSnapshot({ sessionState: 'idle' });
  assert.equal(await controller.refreshSession(), true);
  assert.equal(controller.getState().snapshot?.sessionState, 'idle');
  assert.equal(controller.getState().operation.state, 'idle');
  assert.equal(await controller.interrupt(), false);
  assert.equal(controller.getState().errorCode, 'interrupt_unsupported');
  assert.equal(client.interruptCalls.length, 1);
  await controller.dispose();

  const rejected = setup(makeSnapshot({ sessionState: 'running' }));
  await rejected.controller.start();
  rejected.client.interruptHandler = async (input) => ({
    operationId: input.operationId,
    state: 'rejected',
    errorCode: 'provider_unsupported',
    safeToResendSameOperationId: false,
  });
  assert.equal(await rejected.controller.interrupt(), false);
  assert.equal(rejected.controller.getState().operation.state, 'rejected');
  assert.equal(rejected.controller.getState().errorCode, 'interrupt_unsupported');
  assert.equal(rejected.client.interruptCalls.length, 1);
  await rejected.controller.dispose();

  const unknown = setup(makeSnapshot({ sessionState: 'running' }));
  await unknown.controller.start();
  unknown.client.interruptHandler = async () => {
    throw new Error('connection dropped');
  };
  assert.equal(await unknown.controller.interrupt(), false);
  assert.equal(unknown.controller.getState().operation.state, 'outcome_unknown');
  assert.equal(await unknown.controller.interrupt(), false);
  assert.equal(unknown.client.interruptCalls.length, 1);
  await unknown.controller.dispose();
});

test('fixture composer adapter completes snapshot, attachment, voice, send, interrupt, and refresh', async () => {
  const session = demoData.hosts
    .flatMap((host) => host.workspaces)
    .flatMap((workspace) => workspace.sessions)
    .find((entry) => entry.id === 'session-model');
  assert.ok(session);
  let operationCounter = 0;
  let localCounter = 0;
  const controller = new ComposerController(
    createFixtureComposerGateway(session, { delayMs: 1 }),
    createFixtureComposerPlatform(),
    session.id,
    {
      createOperationId: () => makeOperationId(++operationCounter),
      createLocalId: () => `fixture-local-${++localCounter}`,
    },
  );
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().snapshot?.sessionId, 'session-model');
  assert.equal(controller.setDraft('fixture prompt'), true);
  assert.equal(await controller.pickAttachments('image'), true);
  assert.equal(controller.getState().attachments[0]?.name, 'mobile-photo-1.png');
  assert.equal(await controller.shareAttachment('fixture-local-1'), true);
  assert.equal(controller.getState().noticeCode, 'attachment_shared');
  assert.equal(await controller.startVoice(), true);
  assert.equal(await controller.stopVoice(), true);
  assert.equal(controller.getState().draft.includes('fixture prompt'), true);
  assert.equal(controller.getState().draft.includes('Voice note captured on mobile.'), true);
  assert.equal(await controller.send(), true);
  assert.equal(controller.getState().snapshot?.sessionState, 'running');
  assert.equal(await controller.interrupt(), true);
  assert.equal(controller.getState().operation.state, 'accepted');
  assert.equal(await controller.refreshSession(), true);
  assert.equal(controller.getState().snapshot?.sessionState, 'idle');
  assert.equal(controller.getState().operation.state, 'idle');
  await controller.dispose();
});

test('refresh generations fence stale idle loads and preserve a pending send acceptance', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('race draft'), true);
  const staleLoad = deferred<ReturnType<typeof makeSnapshot>>();
  client.loadHandler = () => staleLoad.promise;
  const refresh = controller.refreshSession();
  assert.equal(controller.getState().refreshing, true);
  assert.equal(await controller.requestRefresh(), false);
  assert.equal(client.loadCalls.length, 2);

  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'session_unavailable');
  assert.equal(client.sendCalls.length, 0);
  staleLoad.resolve(makeSnapshot({ sessionState: 'idle' }));
  assert.equal(await refresh, true);
  assert.equal(controller.getState().refreshing, false);
  assert.equal(controller.getState().errorCode, null);
  client.sendHandler = async (input) => acceptedReceipt(input.operationId);
  assert.equal(await controller.send(), true);
  assert.equal(controller.getState().snapshot?.sessionState, 'running');
  assert.equal(controller.getState().operation.state, 'accepted');
  assert.equal(controller.getState().draft, '');
  await controller.dispose();

  const pending = setup();
  await pending.controller.start();
  assert.equal(pending.controller.setDraft('keep on accepted'), true);
  const send = deferred<ReturnType<typeof acceptedReceipt>>();
  pending.client.sendHandler = () => send.promise;
  const sending = pending.controller.send();
  await settle();
  pending.client.loadHandler = async () => {
    throw new Error('refresh failed while send is in flight');
  };
  assert.equal(await pending.controller.refreshSession(), false);
  assert.notEqual(pending.controller.getState().snapshot, null);
  assert.equal(pending.controller.getState().phase, 'ready');
  assert.equal(pending.controller.getState().errorCode, 'snapshot_invalid');
  assert.equal(pending.controller.getState().operation.state, 'awaiting_receipt');
  send.resolve(acceptedReceipt(makeOperationId(1)));
  assert.equal(await sending, true);
  assert.equal(pending.controller.getState().operation.state, 'accepted');
  assert.equal(pending.controller.getState().draft, '');
  assert.deepEqual(pending.controller.getState().unknownOperationIds, []);
  await pending.controller.dispose();
});

test('refresh button requests coalesce and the latest interrupt refresh wins out-of-order', async () => {
  const dedupe = setup();
  await dedupe.controller.start();
  const pendingRefresh = deferred<ReturnType<typeof makeSnapshot>>();
  dedupe.client.loadHandler = () => pendingRefresh.promise;
  const first = dedupe.controller.requestRefresh();
  const second = dedupe.controller.requestRefresh();
  assert.equal(await second, false);
  assert.equal(dedupe.client.loadCalls.length, 2);
  pendingRefresh.resolve(makeSnapshot());
  assert.equal(await first, true);
  assert.equal(dedupe.controller.getState().refreshing, false);
  await dedupe.controller.dispose();

  const interruptRace = setup(makeSnapshot({ sessionState: 'running' }));
  await interruptRace.controller.start();
  assert.equal(await interruptRace.controller.interrupt(), true);
  const slow = deferred<ReturnType<typeof makeSnapshot>>();
  const fast = deferred<ReturnType<typeof makeSnapshot>>();
  let loadCount = 0;
  interruptRace.client.loadHandler = () =>
    ++loadCount === 1 ? slow.promise : fast.promise;
  const olderRefresh = interruptRace.controller.refreshSession();
  const newerRefresh = interruptRace.controller.refreshSession();
  fast.resolve(makeSnapshot({ sessionState: 'idle' }));
  assert.equal(await newerRefresh, true);
  assert.equal(interruptRace.controller.getState().snapshot?.sessionState, 'idle');
  assert.equal(interruptRace.controller.getState().operation.state, 'idle');
  slow.resolve(makeSnapshot({ sessionState: 'running' }));
  assert.equal(await olderRefresh, false);
  assert.equal(interruptRace.controller.getState().snapshot?.sessionState, 'idle');
  assert.equal(interruptRace.controller.getState().operation.state, 'idle');
  assert.equal(interruptRace.controller.getState().refreshing, false);
  await interruptRace.controller.dispose();
});

test('a ready connection auto-loads an empty snapshot and failed loads expose retry instead of a spinner', async () => {
  const snapshot = makeSnapshot();
  const offline = setup(snapshot, 'offline');
  offline.client.loadHandler = async () => {
    throw new Error('snapshot unavailable');
  };
  await offline.controller.start();
  assert.equal(offline.controller.getState().snapshot, null);
  assert.equal(offline.controller.getState().phase, 'offline');
  offline.client.loadHandler = async () => snapshot;
  offline.controller.setConnectionState('ready');
  assert.equal(offline.controller.getState().phase, 'loading');
  await settle();
  assert.equal(offline.controller.getState().phase, 'ready');
  assert.equal(offline.controller.getState().snapshot?.sessionId, snapshot.sessionId);
  assert.equal(offline.client.loadCalls.length, 2);
  await offline.controller.dispose();

  const failed = setup(snapshot, 'offline');
  failed.client.loadHandler = async () => {
    throw new Error('still unavailable');
  };
  await failed.controller.start();
  failed.controller.setConnectionState('ready');
  assert.equal(failed.controller.getState().phase, 'loading');
  await settle();
  assert.equal(failed.controller.getState().phase, 'error');
  assert.equal(failed.controller.getState().snapshot, null);
  assert.equal(failed.client.loadCalls.length, 2);
  failed.client.loadHandler = async () => snapshot;
  assert.equal(await failed.controller.retryConnection(), true);
  assert.equal(failed.controller.getState().phase, 'ready');
  assert.equal(failed.controller.getState().snapshot?.sessionId, snapshot.sessionId);
  await failed.controller.dispose();
});

test('non-ready transport states isolate in-flight sends and reject late accepted receipts', async () => {
  for (const transport of ['loading', 'offline', 'error'] as const) {
    const { client, controller } = setup();
    await controller.start();
    assert.equal(controller.setDraft(`isolate ${transport}`), true);
    const pending = deferred<ReturnType<typeof acceptedReceipt>>();
    client.sendHandler = () => pending.promise;
    const sending = controller.send();
    await settle();
    controller.setConnectionState(transport);
    assert.equal(controller.getState().phase, transport);
    assert.equal(controller.getState().operation.state, 'outcome_unknown');
    assert.deepEqual(controller.getState().unknownOperationIds, [makeOperationId(1)]);
    assert.equal(controller.getState().draft, `isolate ${transport}`);
    if (transport === 'offline') controller.setConnectionState('ready');
    pending.resolve(acceptedReceipt(makeOperationId(1)));
    assert.equal(await sending, false);
    assert.equal(controller.getState().operation.state, 'outcome_unknown');
    assert.equal(controller.getState().draft, `isolate ${transport}`);
    assert.equal(controller.getState().snapshot?.sessionState, 'idle');
    await controller.dispose();
  }
});

test('operation IDs reject invalid or duplicate injected values and default to validated UUIDs', async () => {
  const snapshot = makeSnapshot();
  const duplicateClient = new FakeComposerClient();
  duplicateClient.snapshot = snapshot;
  const injectedOperationId = makeOperationId(20);
  const duplicateController = new ComposerController(
    duplicateClient,
    new FakeComposerPlatform(),
    snapshot.sessionId,
    { createOperationId: () => injectedOperationId },
  );
  await duplicateController.start();
  duplicateController.setDraft('first');
  duplicateClient.sendHandler = async (input) => ({
    operationId: input.operationId,
    state: 'rejected',
    errorCode: 'session_busy',
    safeToResendSameOperationId: false,
  });
  assert.equal(await duplicateController.send(), false);
  assert.equal(duplicateClient.sendCalls[0]?.operationId, injectedOperationId);
  assert.equal(await duplicateController.send(), false);
  const fallbackId = duplicateClient.sendCalls[1]!.operationId;
  assert.notEqual(fallbackId, injectedOperationId);
  assert.equal(isMobileOperationId(fallbackId), true);
  assert.deepEqual(duplicateController.getState().unknownOperationIds, []);
  await duplicateController.dispose();

  const throwingClient = new FakeComposerClient();
  throwingClient.snapshot = snapshot;
  const throwingController = new ComposerController(
    throwingClient,
    new FakeComposerPlatform(),
    snapshot.sessionId,
    {
      createOperationId: () => {
        throw new Error('collision');
      },
    },
  );
  await throwingController.start();
  throwingController.setDraft('after generator errors');
  throwingClient.sendHandler = async (input) => acceptedReceipt(input.operationId);
  assert.equal(await throwingController.send(), true);
  assert.equal(isMobileOperationId(throwingClient.sendCalls[0]!.operationId), true);
  await throwingController.dispose();

  const defaultClient = new FakeComposerClient();
  defaultClient.snapshot = snapshot;
  const defaultController = new ComposerController(
    defaultClient,
    new FakeComposerPlatform(),
    snapshot.sessionId,
  );
  await defaultController.start();
  defaultController.setDraft('default ids');
  defaultClient.sendHandler = async (input) => ({
    operationId: input.operationId,
    state: 'rejected',
    errorCode: 'session_busy',
    safeToResendSameOperationId: false,
  });
  assert.equal(await defaultController.send(), false);
  assert.equal(await defaultController.send(), false);
  assert.notEqual(
    defaultClient.sendCalls[0]?.operationId,
    defaultClient.sendCalls[1]?.operationId,
  );
  assert.equal(isMobileOperationId(defaultClient.sendCalls[0]?.operationId), true);
  assert.equal(isMobileOperationId(defaultClient.sendCalls[1]?.operationId), true);
  await defaultController.dispose();

  const allocator = new ComposerOperationIdAllocator(() => 'op-unknown');
  const generated = allocator.next();
  assert.notEqual(generated, 'op-unknown');
  assert.equal(isMobileOperationId(generated), true);
});

test('missing secure randomness fails closed before dispatch with a visible error', async () => {
  setMobileOperationUuidSource(null);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
    const snapshot = makeSnapshot();
    const client = new FakeComposerClient();
    client.snapshot = snapshot;
    const controller = new ComposerController(
      client,
      new FakeComposerPlatform(),
      snapshot.sessionId,
      {
        createOperationId: () => {
          throw new Error('injected generator unavailable');
        },
      },
    );
    await controller.start();
    assert.equal(controller.setDraft('do not dispatch without secure ID'), true);
    assert.equal(await controller.send(), false);
    assert.equal(client.sendCalls.length, 0);
    assert.equal(controller.getState().errorCode, 'operation_id_unavailable');
    assert.equal(controller.getState().draft, 'do not dispatch without secure ID');
    await controller.dispose();
  } finally {
    setMobileOperationUuidSource(null);
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});

test('labels reject expanded path and URL forms while normal labels and URL/path drafts remain valid', async () => {
  const valid = makeSnapshot();
  const blocked = [
    '/mnt/data/project',
    '/home/alice/secret',
    '/tmp/output.log',
    '../outside',
    '~/notes.txt',
    'data:text/plain,hello',
    'mailto:alice@example.com',
    'https://example.com/session',
    'endpoint=https://example.com/session',
    'path=/mnt/data/project',
    'C:\\Users\\alice\\project',
    'Bearer synthetic-token',
  ];
  for (const label of blocked) {
    assert.equal(validateComposerSnapshot({ ...valid, providerLabel: label }), null, label);
    assert.equal(validateComposerSnapshot({ ...valid, modelLabel: label }), null, label);
    assert.equal(validateComposerSnapshot({ ...valid, permissionLabel: label }), null, label);
    assert.equal(
      validateComposerSnapshot({
        ...valid,
        models: [{ ...valid.models[0]!, label }],
      }),
      null,
      label,
    );
    assert.equal(
      validateComposerSnapshot({
        ...valid,
        permissions: [{ ...valid.permissions[0]!, label }],
      }),
      null,
      label,
    );
    assert.equal(
      validateComposerSnapshot({
        ...valid,
        permissions: [{ ...valid.permissions[0]!, detail: label }],
      }),
      null,
      label,
    );
  }
  for (const label of [
    'Codex',
    'GPT-5.4 mini',
    'Read only',
    'Workspace tools',
    'CI/CD',
    'A/B testing',
    'Time: 10:00',
    'Model: GPT-5',
    'Data: ready',
    'Mailto: disabled',
  ]) {
    assert.notEqual(validateComposerSnapshot({ ...valid, providerLabel: label }), null, label);
    assert.notEqual(validateComposerSnapshot({ ...valid, modelLabel: label }), null, label);
    assert.notEqual(validateComposerSnapshot({ ...valid, permissionLabel: label }), null, label);
  }

  const { controller } = setup();
  await controller.start();
  const drafts = [
    'See https://example.com/docs',
    'Inspect /mnt/data/report.txt',
    '/home/alice/project/file.ts',
    '/tmp/output.log',
    '../draft.txt',
    '~/draft.txt',
    'data:text/plain,hello',
    'mailto:alice@example.com',
  ];
  for (const draft of drafts) {
    assert.equal(controller.setDraft(draft), true, draft);
    assert.equal(controller.getState().draft, draft);
  }
  assert.equal(controller.setDraft('api_key=secret-value'), false);
  assert.equal(controller.getState().errorCode, 'draft_invalid');
  assert.equal(controller.getState().draft, drafts[drafts.length - 1]);
  await controller.dispose();
});

test('persistent unknown write guards survive controller recreation and fail closed when unreadable', async () => {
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
  const scope: UnknownWriteGuardScope = {
    gatewayId: 'gw:v1:persistent-guard',
    deviceId: 'dev:v1:persistent-guard',
    userScope: 'user-scope-persistent',
    sessionId: 'sess:v1:persistent-guard',
  };
  const client = new FakeComposerClient();
  client.snapshot = makeSnapshot({ sessionId: scope.sessionId });
  client.sendHandler = async () => {
    throw new Error('lost after dispatch');
  };
  const platform = new FakeComposerPlatform();
  const first = new ComposerController(client, platform, scope.sessionId, {
    createOperationId: () => makeOperationId(61),
    unknownWriteGuard: createPersistentUnknownWriteGuard(scope, { storage }),
  });
  await first.start();
  assert.equal(first.setDraft('write once'), true);
  assert.equal(await first.send(), false);
  await settle();
  assert.equal(first.getState().unknownOperationIds.includes(makeOperationId(61)), true);
  const [storageKey, storedValue] = [...values.entries()].find(([key]) =>
    key.startsWith('sovrel.composer.unknown-writes.v1.'),
  )!;
  assert.match(storageKey, /^sovrel\.composer\.unknown-writes\.v1\.[0-9a-f]{64}$/);
  assert.equal(storageKey.includes(scope.gatewayId), false);
  assert.equal(JSON.parse(storedValue).includes(makeOperationId(61)), true);
  await first.dispose();

  const secondClient = new FakeComposerClient();
  secondClient.snapshot = makeSnapshot({ sessionId: scope.sessionId });
  const second = new ComposerController(
    secondClient,
    new FakeComposerPlatform(),
    scope.sessionId,
    {
      createOperationId: () => makeOperationId(62),
      unknownWriteGuard: createPersistentUnknownWriteGuard(scope, { storage }),
    },
  );
  await second.start();
  assert.equal(second.getState().unknownOperationIds.includes(makeOperationId(61)), true);
  assert.equal(second.setDraft('blocked after remount'), false);
  assert.equal(second.getState().errorCode, 'unknown_write_blocked');
  assert.equal(await second.pickAttachments('image'), false);
  assert.equal(secondClient.sendCalls.length, 0);
  await second.dispose();

  const uploadClient = new FakeComposerClient();
  uploadClient.snapshot = makeSnapshot({ sessionId: 'sess:v1:upload-guard' });
  uploadClient.uploadHandler = async () => {
    throw new ComposerGatewayError({
      code: 'operation_outcome_unknown',
      outcomeUnknown: true,
      operationId: makeOperationId(63),
    });
  };
  const uploadFirst = new ComposerController(
    uploadClient,
    new FakeComposerPlatform(),
    'sess:v1:upload-guard',
    {
      createOperationId: () => makeOperationId(64),
      unknownWriteGuard: createPersistentUnknownWriteGuard(
        { ...scope, sessionId: 'sess:v1:upload-guard' },
        { storage },
      ),
    },
  );
  await uploadFirst.start();
  assert.equal(
    await uploadFirst.attachPickedAttachments([pickedImage()]),
    false,
  );
  await settle();
  assert.equal(
    uploadFirst.getState().unknownOperationIds.includes(makeOperationId(63)),
    true,
  );
  await uploadFirst.dispose();
  const uploadSecondClient = new FakeComposerClient();
  uploadSecondClient.snapshot = makeSnapshot({ sessionId: 'sess:v1:upload-guard' });
  const uploadSecond = new ComposerController(
    uploadSecondClient,
    new FakeComposerPlatform(),
    'sess:v1:upload-guard',
    {
      unknownWriteGuard: createPersistentUnknownWriteGuard(
        { ...scope, sessionId: 'sess:v1:upload-guard' },
        { storage },
      ),
    },
  );
  await uploadSecond.start();
  assert.equal(uploadSecond.setDraft('blocked upload'), false);
  assert.equal(uploadSecond.getState().errorCode, 'unknown_write_blocked');
  await uploadSecond.dispose();

  const unreadableClient = new FakeComposerClient();
  unreadableClient.snapshot = makeSnapshot({ sessionId: 'sess:v1:unreadable-guard' });
  const unreadable = new ComposerController(
    unreadableClient,
    new FakeComposerPlatform(),
    'sess:v1:unreadable-guard',
    {
      unknownWriteGuard: createPersistentUnknownWriteGuard(
        {
          ...scope,
          gatewayId: 'gw:v1:unreadable-guard',
          sessionId: 'sess:v1:unreadable-guard',
        },
        {
          storage: {
            async getItem() {
              throw new Error('secure storage unavailable');
            },
            async setItem() {},
            async deleteItem() {},
          },
        },
      ),
    },
  );
  await unreadable.start();
  assert.equal(
    unreadable.getState().unknownOperationIds.includes('persistent-guard-unreadable'),
    true,
  );
  assert.equal(unreadable.setDraft('blocked by unreadable guard'), false);
  await unreadable.dispose();
});
