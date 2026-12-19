import assert from 'node:assert/strict';
import test from 'node:test';
import { ComposerController } from '../src/features/composer/composerController';
import {
  validateComposerSnapshot,
  validateOperationReceipt,
} from '../src/features/composer/composerValidation';
import { createFixtureComposerGateway } from '../src/features/composer/fixtureGateway';
import { createFixtureComposerPlatform } from '../src/features/composer/fixturePlatform';
import { demoData } from '../src/fixtures/demoData';
import {
  acceptedReceipt,
  deferred,
  FakeComposerClient,
  FakeComposerPlatform,
  makeSnapshot,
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
    createOperationId: () => `op-${++operationCounter}`,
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
  const receipt = acceptedReceipt('op-safe');
  assert.notEqual(validateOperationReceipt(receipt, { operationId: 'op-safe' }), null);
  assert.equal(
    validateOperationReceipt(
      { ...receipt, safeToResendSameOperationId: true },
      { operationId: 'op-safe' },
    ),
    null,
  );
  assert.equal(validateOperationReceipt(receipt, { operationId: 'other-op' }), null);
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
  assert.equal(sent.operationId, 'op-1');
  assert.equal(sent.sessionId, 'session-test');
  assert.equal(sent.text, '  / @file exact input\nwith indentation  ');
  assert.deepEqual(sent.attachmentIds, ['local-1']);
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
  assert.equal(client.sendCalls[0]?.operationId, 'op-1');
  assert.equal(client.sendCalls[1]?.operationId, 'op-2');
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
  assert.deepEqual(controller.getState().unknownOperationIds, ['op-1']);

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
  assert.equal(client.cancelCalls[0]?.operationId, 'op-1');
  assert.equal(controller.getState().operation.state, 'canceled');
  assert.equal(controller.getState().draft, 'cancel this dispatch');
  assert.equal(controller.getState().attachments[0]?.uploadState, 'ready');

  pending.resolve(acceptedReceipt('op-1'));
  assert.equal(await sending, false);
  assert.equal(controller.getState().operation.state, 'canceled');
  assert.equal(controller.getState().draft, 'cancel this dispatch');
  assert.equal(client.sendCalls.length, 1);

  client.sendHandler = async (input) => acceptedReceipt(input.operationId);
  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 2);
  assert.equal(client.sendCalls[1]?.operationId, 'op-2');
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

  pending.resolve(acceptedReceipt('op-1'));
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
  sendPending.resolve(acceptedReceipt('op-1'));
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
  interruptPending.resolve(acceptedReceipt('op-1'));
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
  assert.deepEqual(controller.getState().unknownOperationIds, ['op-1']);

  pending.resolve(acceptedReceipt('op-1'));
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
  assert.equal(client.interruptCalls[0]?.operationId, 'op-1');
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
      createOperationId: () => `fixture-op-${++operationCounter}`,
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
