import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ComposerController,
  mergeVoiceTranscriptIntoDraft,
} from '../src/features/composer/composerController';
import type {
  ComposerAttachmentReceipt,
  ComposerTranscriptionResult,
} from '../src/features/composer/types';
import {
  deferred,
  FakeComposerClient,
  FakeComposerPlatform,
  makeOperationId,
  makeSnapshot,
  mediaToken,
  pickedFile,
  pickedImage,
} from './composer-test-helpers';

async function settle(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function setup(
  snapshot = makeSnapshot(),
  connection: 'ready' | 'offline' = 'ready',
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

test('attachments upload with opaque metadata, can be shared safely, and can come from shared intake', async () => {
  const { client, platform, controller } = setup();
  await controller.start();
  assert.equal(await controller.pickAttachments('image'), true);
  const uploaded = controller.getState().attachments[0]!;
  assert.equal(uploaded.uploadId, 'local-1');
  assert.equal(uploaded.attachmentId, mediaToken(1));
  assert.equal(uploaded.uploadState, 'ready');
  assert.equal(uploaded.name, 'photo.png');
  assert.equal(client.uploadCalls[0]?.attachment.sourceToken, 'pick-token-1');

  assert.equal(await controller.shareAttachment('local-1'), true);
  assert.deepEqual(platform.shareCalls[0], {
    attachmentId: mediaToken(1),
    name: 'photo.png',
    mimeType: 'image/png',
  });
  assert.equal(controller.getState().noticeCode, 'attachment_shared');

  platform.shareHandler = async () => 'unsupported';
  assert.equal(await controller.shareAttachment('local-1'), true);
  assert.equal(controller.getState().noticeCode, 'attachment_share_unsupported');
  assert.equal(controller.removeAttachment('local-1'), true);
  assert.deepEqual(controller.getState().attachments, []);

  assert.equal(await controller.importSharedAttachments(), true);
  assert.equal(platform.sharedCalls.length, 1);
  assert.equal(controller.getState().attachments[0]?.name, 'shared.txt');
  assert.equal(controller.getState().attachments[0]?.uploadState, 'ready');
  await controller.dispose();
});

test('attachment validation fails closed on limits, kinds, paths, and unsafe receipts', async () => {
  const restricted = setup(
    makeSnapshot({
      limits: {
        maxTextLength: 120,
        maxAttachments: 1,
        maxAttachmentBytes: 2_000,
        maxRecordingMs: 5_000,
        allowedAttachmentKinds: ['image'],
      },
    }),
  );
  await restricted.controller.start();
  assert.equal(
    await restricted.controller.attachPickedAttachments([
      pickedImage({ sizeBytes: 512 }),
      pickedImage({ sourceToken: 'pick-token-2', name: 'second.png', sizeBytes: 512 }),
    ]),
    false,
  );
  assert.equal(restricted.controller.getState().errorCode, 'attachment_limit');
  assert.equal(restricted.client.uploadCalls.length, 0);
  assert.equal(
    await restricted.controller.attachPickedAttachments([
      pickedImage({ sizeBytes: 2_001 }),
    ]),
    false,
  );
  assert.equal(restricted.controller.getState().errorCode, 'attachment_too_large');
  assert.equal(
    await restricted.controller.attachPickedAttachments([pickedFile()]),
    false,
  );
  assert.equal(restricted.controller.getState().errorCode, 'attachment_kind_unsupported');
  assert.equal(
    await restricted.controller.attachPickedAttachments([
      pickedImage({ name: 'C:\\Users\\admin\\photo.png' }),
    ]),
    false,
  );
  assert.equal(restricted.controller.getState().errorCode, 'attachment_invalid');
  assert.equal(
    await restricted.controller.attachPickedAttachments([
      pickedImage({ sourceToken: 'file:///tmp/photo.png' }),
    ]),
    false,
  );
  assert.equal(restricted.controller.getState().errorCode, 'attachment_invalid');
  assert.equal(restricted.client.uploadCalls.length, 0);

  assert.equal(
    await restricted.controller.attachPickedAttachments([pickedImage()]),
    true,
  );
  assert.equal(await restricted.controller.pickAttachments('image'), false);
  assert.equal(restricted.controller.getState().errorCode, 'attachment_limit');
  assert.equal(restricted.platform.pickCalls.length, 0);
  await restricted.controller.dispose();

  const unsupported = setup(
    makeSnapshot({
      capabilities: {
        ...makeSnapshot().capabilities,
        attachments: 'unsupported',
      },
    }),
  );
  await unsupported.controller.start();
  assert.equal(await unsupported.controller.pickAttachments(), false);
  assert.equal(unsupported.controller.getState().errorCode, 'attachments_unsupported');
  assert.equal(unsupported.platform.pickCalls.length, 0);
  await unsupported.controller.dispose();
});

test('attachment upload failure is visible, blocks send, keeps draft, and has no automatic retry', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('draft must survive'), true);
  client.uploadHandler = async () => {
    throw new Error('upload stream dropped');
  };
  assert.equal(await controller.attachPickedAttachments([pickedImage()]), false);
  assert.equal(client.uploadCalls.length, 1);
  assert.equal(controller.getState().attachments[0]?.uploadState, 'failed');
  assert.equal(controller.getState().errorCode, 'attachment_upload_failed');
  assert.equal(controller.getState().draft, 'draft must survive');

  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'attachment_not_ready');
  assert.equal(client.sendCalls.length, 0);
  await settle();
  assert.equal(client.uploadCalls.length, 1);

  assert.equal(controller.removeAttachment('local-1'), true);
  assert.equal(controller.getState().errorCode, null);
  client.uploadHandler = async (input) => ({
    attachmentId: mediaToken(2),
    name: input.attachment.name,
    kind: input.attachment.kind,
    mimeType: input.attachment.mimeType,
    sizeBytes: input.attachment.sizeBytes,
  });
  assert.equal(await controller.attachPickedAttachments([pickedImage()]), true);
  assert.equal(await controller.send(), true);
  assert.deepEqual(client.sendCalls[0]?.attachmentIds, [mediaToken(2)]);
  await controller.dispose();
});

test('malformed attachment receipts fail closed and never expose paths', async () => {
  const { client, controller } = setup();
  await controller.start();
  client.uploadHandler = async (input) =>
    ({
      attachmentId: input.uploadId,
      name: input.attachment.name,
      kind: input.attachment.kind,
      mimeType: input.attachment.mimeType,
      sizeBytes: input.attachment.sizeBytes,
      path: '/home/admin/private.png',
    }) as unknown as ComposerAttachmentReceipt;
  assert.equal(await controller.attachPickedAttachments([pickedImage()]), false);
  assert.equal(controller.getState().attachments[0]?.uploadState, 'failed');
  assert.equal(JSON.stringify(controller.getState()).includes('/home/admin'), false);
  await controller.dispose();
});

test('canceling an uploading attachment aborts it and ignores the late response', async () => {
  const { client, controller } = setup();
  await controller.start();
  const pending = deferred<ComposerAttachmentReceipt>();
  let observedSignal: AbortSignal | undefined;
  client.uploadHandler = (_input, options) => {
    observedSignal = options?.signal;
    return pending.promise;
  };
  const uploading = controller.attachPickedAttachments([pickedImage()]);
  await settle();
  assert.equal(controller.getState().attachments[0]?.uploadState, 'uploading');
  assert.equal(controller.cancelAttachmentUpload('local-1'), true);
  assert.equal(observedSignal?.aborted, true);
  assert.deepEqual(controller.getState().attachments, []);

  pending.resolve({
    attachmentId: 'late',
    name: 'photo.png',
    kind: 'image',
    mimeType: 'image/png',
    sizeBytes: 1_024,
  });
  assert.equal(await uploading, false);
  assert.deepEqual(controller.getState().attachments, []);
  assert.equal(controller.getState().errorCode, null);
  await controller.dispose();
});

test('voice transcription enters the draft only and never sends automatically', async () => {
  const { client, controller } = setup();
  await controller.start();
  assert.equal(controller.setDraft('existing'), true);
  assert.equal(await controller.startVoice(), true);
  assert.equal(controller.getState().voice.status, 'recording');
  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'operation_in_progress');
  assert.equal(client.sendCalls.length, 0);
  assert.equal(await controller.stopVoice(), true);
  assert.equal(client.transcribeCalls.length, 1);
  assert.deepEqual(Object.keys(client.transcribeCalls[0]!).sort(), [
    'audioToken',
    'durationMs',
    'operationId',
    'sessionId',
    'sizeBytes',
  ]);
  assert.equal(client.transcribeCalls[0]?.audioToken, 'audio-token-1');
  assert.equal(controller.getState().draft, 'existing voice text');
  assert.equal(controller.getState().voice.status, 'idle');
  assert.equal(client.sendCalls.length, 0);
  assert.equal(mergeVoiceTranscriptIntoDraft('hello ', ' world '), 'hello world');
  assert.equal(mergeVoiceTranscriptIntoDraft('', ' hello '), 'hello');

  assert.equal(await controller.send(), true);
  assert.equal(client.sendCalls.length, 1);
  await controller.dispose();
});

test('voice capture can be canceled during recording or transcription without late draft writes', async () => {
  const recording = setup();
  await recording.controller.start();
  assert.equal(recording.controller.setDraft('unchanged'), true);
  assert.equal(await recording.controller.startVoice(), true);
  assert.equal(recording.controller.cancelVoice(), true);
  assert.equal(recording.platform.recordingCancelCalls, 1);
  assert.equal(recording.controller.getState().voice.status, 'canceled');
  assert.equal(recording.controller.getState().draft, 'unchanged');
  assert.equal(await recording.controller.stopVoice(), false);
  assert.equal(recording.client.transcribeCalls.length, 0);
  await recording.controller.dispose();

  const transcribing = setup();
  await transcribing.controller.start();
  const transcription = deferred<ComposerTranscriptionResult>();
  transcribing.client.transcribeHandler = () => transcription.promise;
  assert.equal(await transcribing.controller.startVoice(), true);
  const stopping = transcribing.controller.stopVoice();
  await settle();
  assert.equal(transcribing.controller.getState().voice.status, 'transcribing');
  assert.equal(transcribing.controller.cancelVoice(), true);
  assert.equal(transcribing.controller.getState().voice.status, 'canceled');
  transcription.resolve({
    operationId: makeOperationId(1),
    state: 'completed',
    text: 'late words',
    errorCode: null,
    safeToResendSameOperationId: false,
  });
  assert.equal(await stopping, false);
  assert.equal(transcribing.controller.getState().draft, '');
  assert.equal(transcribing.client.transcribeCalls.length, 1);
  await transcribing.controller.dispose();
});

test('voice boundaries surface unsupported, permission, duration, receipt, and limit failures', async () => {
  const unsupported = setup(
    makeSnapshot({
      capabilities: { ...makeSnapshot().capabilities, voice: 'unsupported' },
    }),
  );
  await unsupported.controller.start();
  assert.equal(await unsupported.controller.startVoice(), false);
  assert.equal(unsupported.controller.getState().voice.errorCode, 'voice_unsupported');
  assert.equal(unsupported.platform.startRecordingCalls.length, 0);
  await unsupported.controller.dispose();

  const offline = setup(makeSnapshot(), 'offline');
  await offline.controller.start();
  assert.equal(await offline.controller.startVoice(), false);
  assert.equal(offline.controller.getState().voice.errorCode, 'offline_no_queue');
  assert.equal(offline.platform.startRecordingCalls.length, 0);
  await offline.controller.dispose();

  const denied = setup();
  await denied.controller.start();
  denied.platform.startRecordingHandler = async () => {
    const error = new Error('denied');
    (error as Error & { code: string }).code = 'permission_denied';
    throw error;
  };
  assert.equal(await denied.controller.startVoice(), false);
  assert.equal(denied.controller.getState().voice.errorCode, 'voice_permission_denied');
  await denied.controller.dispose();

  const tooLong = setup();
  await tooLong.controller.start();
  tooLong.platform.stopResult = {
    audioToken: 'audio-token-1',
    durationMs: 5_001,
    sizeBytes: 2_048,
  };
  assert.equal(await tooLong.controller.startVoice(), true);
  assert.equal(await tooLong.controller.stopVoice(), false);
  assert.equal(tooLong.controller.getState().voice.errorCode, 'voice_too_long');
  assert.equal(tooLong.client.transcribeCalls.length, 0);
  await tooLong.controller.dispose();

  const tooLarge = setup(makeSnapshot({ limits: { ...makeSnapshot().limits, maxTextLength: 10 } }));
  await tooLarge.controller.start();
  assert.equal(await tooLarge.controller.attachPickedAttachments([pickedFile()]), true);
  assert.equal(tooLarge.controller.setDraft('12345'), true);
  tooLarge.client.transcribeHandler = async (input) => ({
    operationId: input.operationId,
    state: 'completed',
    text: '123456',
    errorCode: null,
    safeToResendSameOperationId: false,
  });
  assert.equal(await tooLarge.controller.startVoice(), true);
  assert.equal(await tooLarge.controller.stopVoice(), false);
  assert.equal(tooLarge.controller.getState().voice.errorCode, 'voice_transcript_too_long');
  assert.equal(tooLarge.controller.getState().draft, '12345');
  await tooLarge.controller.dispose();

  const rejected = setup();
  await rejected.controller.start();
  rejected.client.transcribeHandler = async (input) => ({
    operationId: input.operationId,
    state: 'rejected',
    text: null,
    errorCode: 'provider_unsupported',
    safeToResendSameOperationId: false,
  });
  assert.equal(await rejected.controller.startVoice(), true);
  assert.equal(await rejected.controller.stopVoice(), false);
  assert.equal(rejected.controller.getState().voice.errorCode, 'voice_unsupported');
  assert.equal(rejected.client.transcribeCalls.length, 1);
  await rejected.controller.dispose();

  const unknown = setup();
  await unknown.controller.start();
  unknown.client.transcribeHandler = async () => {
    throw new Error('unknown transport failure');
  };
  assert.equal(await unknown.controller.startVoice(), true);
  assert.equal(await unknown.controller.stopVoice(), false);
  assert.equal(unknown.controller.getState().voice.status, 'outcome_unknown');
  assert.equal(
    unknown.controller.getState().voice.errorCode,
    'voice_transcribe_outcome_unknown',
  );
  assert.equal(unknown.client.transcribeCalls.length, 1);
  await unknown.controller.dispose();
});

test('connection loss aborts an in-flight upload and a late response never becomes ready', async () => {
  const { client, controller } = setup();
  await controller.start();
  const pending = deferred<ComposerAttachmentReceipt>();
  let observedSignal: AbortSignal | undefined;
  client.uploadHandler = (_input, options) => {
    observedSignal = options?.signal;
    return pending.promise;
  };
  const uploading = controller.attachPickedAttachments([pickedImage()]);
  await settle();
  assert.equal(controller.getState().attachments[0]?.uploadState, 'uploading');
  assert.equal(observedSignal?.aborted, false);

  controller.setConnectionState('offline');
  assert.equal(observedSignal?.aborted, true);
  assert.equal(controller.getState().attachments[0]?.uploadState, 'failed');
  assert.equal(controller.getState().attachments[0]?.errorCode, 'attachment_canceled');
  controller.setConnectionState('ready');
  pending.resolve({
    attachmentId: 'late-attachment',
    name: 'photo.png',
    kind: 'image',
    mimeType: 'image/png',
    sizeBytes: 1_024,
  });
  assert.equal(await uploading, false);
  assert.equal(controller.getState().attachments[0]?.uploadState, 'failed');
  assert.equal(controller.getState().attachments[0]?.attachmentId, null);
  assert.equal(client.uploadCalls.length, 1);
  assert.equal(await controller.send(), false);
  assert.equal(controller.getState().errorCode, 'attachment_not_ready');
  await controller.dispose();
});

test('synchronous voice handle cancel failures do not interrupt cleanup paths', async () => {
  const throwingHandle = async () => ({
    async stop() {
      return { audioToken: 'audio-token-1', durationMs: 1_200, sizeBytes: 2_048 };
    },
    cancel(): void {
      throw new Error('cancel failed synchronously');
    },
  });

  const canceled = setup();
  await canceled.controller.start();
  canceled.platform.startRecordingHandler = throwingHandle;
  assert.equal(await canceled.controller.startVoice(), true);
  assert.doesNotThrow(() => canceled.controller.cancelVoice());
  assert.equal(canceled.controller.getState().voice.status, 'canceled');
  assert.equal(canceled.platform.recordingCancelCalls, 1);
  await canceled.controller.dispose();

  const disposed = setup();
  await disposed.controller.start();
  disposed.platform.startRecordingHandler = throwingHandle;
  assert.equal(await disposed.controller.startVoice(), true);
  await assert.doesNotReject(() => disposed.controller.dispose());
  assert.equal(disposed.controller.getState().phase, 'disposed');
  assert.equal(disposed.platform.recordingCancelCalls, 1);

  const disconnected = setup();
  await disconnected.controller.start();
  disconnected.platform.startRecordingHandler = throwingHandle;
  assert.equal(await disconnected.controller.startVoice(), true);
  assert.doesNotThrow(() => disconnected.controller.setConnectionState('offline'));
  assert.equal(disconnected.controller.getState().voice.status, 'rejected');
  assert.equal(disconnected.controller.getState().voice.errorCode, 'offline_no_queue');
  assert.equal(disconnected.platform.recordingCancelCalls, 1);
  await disconnected.controller.dispose();
});

test('URL and path drafts follow the same rules for manual input and voice transcription', async () => {
  const { client, controller } = setup();
  await controller.start();
  const allowed = [
    'Check https://example.com/docs',
    'Inspect /mnt/data/report.txt',
    'Open /home/alice/file.txt',
    'Read /tmp/output.log',
    'See ../notes.md',
    'Open ~/notes.md',
    'data:text/plain,hello',
    'mailto:alice@example.com',
  ];
  for (const text of allowed) {
    assert.equal(controller.setDraft(text), true, text);
    assert.equal(controller.getState().draft, text);
  }
  assert.equal(controller.setDraft('api_key=secret-value'), false);
  assert.equal(controller.getState().errorCode, 'draft_invalid');
  assert.equal(controller.setDraft(''), true);

  client.transcribeHandler = async (input) => ({
    operationId: input.operationId,
    state: 'completed',
    text: 'Inspect /mnt/data/report.txt or mailto:alice@example.com',
    errorCode: null,
    safeToResendSameOperationId: false,
  });
  assert.equal(await controller.startVoice(), true);
  assert.equal(await controller.stopVoice(), true);
  assert.equal(
    controller.getState().draft,
    'Inspect /mnt/data/report.txt or mailto:alice@example.com',
  );
  assert.equal(controller.setDraft(''), true);

  client.transcribeHandler = async (input) => ({
    operationId: input.operationId,
    state: 'completed',
    text: 'Use sk-proj-0123456789abcdef for the request',
    errorCode: null,
    safeToResendSameOperationId: false,
  });
  assert.equal(await controller.startVoice(), true);
  assert.equal(await controller.stopVoice(), false);
  assert.equal(controller.getState().voice.errorCode, 'voice_transcript_invalid');
  assert.equal(controller.getState().draft, '');
  assert.equal(client.transcribeCalls.length, 2);
  await controller.dispose();
});
