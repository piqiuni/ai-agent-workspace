import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { decodeBinaryTransferFrame } from '@sovrel/mobile-contracts';

import { ComposerController } from '../src/features/composer/composerController';
import { ComposerSha256 } from '../src/features/composer/composerSha256';
import { createRealComposerGatewayClient } from '../src/features/composer/realGatewayClient';
import type {
  ComposerPlatformAdapter,
  ComposerSnapshot,
} from '../src/features/composer/types';
import { makeOperationId, mediaToken, pickedImage } from './composer-test-helpers';

const SESSION_ID = 'sess:v1:0123456789abcdef0123456789abcdef';
const UPLOAD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ATTACHMENT_ID = mediaToken(1);
const PAYLOAD = new Uint8Array(1024).map((_, index) => (index * 17) & 0xff);

function snapshot(overrides: Partial<ComposerSnapshot> = {}): ComposerSnapshot {
  const base: ComposerSnapshot = {
    sessionId: SESSION_ID,
    sessionState: 'idle',
    provider: 'codex',
    providerLabel: 'Codex',
    modelId: 'gpt-test',
    modelLabel: 'GPT Test',
    permissionId: 'default',
    permissionLabel: 'Default',
    models: [{ id: 'gpt-test', label: 'GPT Test', available: true }],
    permissions: [{ id: 'default', label: 'Default', detail: null }],
    capabilities: {
      send: 'supported',
      interrupt: 'supported',
      cancelPending: 'unsupported',
      attachments: 'supported',
      voice: 'unsupported',
      modelSelection: 'unsupported',
      permissionSelection: 'unsupported',
    },
    limits: {
      maxTextLength: 12_000,
      maxAttachments: 2,
      maxAttachmentBytes: 10_000,
      maxRecordingMs: 120_000,
      allowedAttachmentKinds: ['image'],
    },
  };
  return Object.freeze({
    ...base,
    ...overrides,
    capabilities: overrides.capabilities ?? base.capabilities,
    limits: overrides.limits ?? base.limits,
    models: overrides.models ?? base.models,
    permissions: overrides.permissions ?? base.permissions,
  });
}

function receipt(
  operationId: string,
  method: string,
  state: 'accepted' | 'completed' | 'rejected' | 'outcome_unknown',
  resultRef?: { readonly kind: string; readonly id: string },
  error?: { readonly code: string; readonly messageKey: string },
) {
  return {
    operationId,
    method,
    state,
    fingerprintMatched: true,
    safeToResendSameOperationId: false,
    ...(resultRef ? { resultRef } : {}),
    ...(error
      ? {
          error: {
            ...error,
            safeToRetrySameOperation: false,
          },
        }
      : {}),
    settledAt: 1_800_000_000_000,
  };
}

class FakeComposerTransport {
  readonly requests: Array<{
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly operationId?: string;
  }> = [];
  readonly binaryFrames: Uint8Array[] = [];
  committedBytes = 0;
  completeCalls = 0;
  forceCompleteUnknown = false;
  forceSendDeterministic = false;
  forceSendUnknown = false;
  forceSendRevoked = false;
  operationStatusResponse: unknown = null;
  snapshotOverride: Partial<ComposerSnapshot> | null = null;

  async request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown> {
    this.requests.push({
      method,
      params,
      ...(options?.operationId ? { operationId: options.operationId } : {}),
    });
    const operationId = options?.operationId ?? '';
    if (method === 'sessions.input.snapshot') {
      return snapshot(this.snapshotOverride ?? {});
    }
    if (method === 'sessions.send') {
      if (this.forceSendRevoked) {
        throw {
          code: 'protocol_failed',
          protocolCode: 'authorization_revoked',
          safeToRetrySameOperation: false,
        };
      }
      if (this.forceSendDeterministic) {
        throw {
          code: 'protocol_failed',
          protocolCode: 'invalid_params',
          safeToRetrySameOperation: true,
        };
      }
      if (this.forceSendUnknown) throw new Error('connection lost after dispatch');
      return receipt(operationId, method, 'accepted', {
        kind: 'session',
        id: SESSION_ID,
      });
    }
    if (method === 'sessions.interrupt') {
      return receipt(operationId, method, 'accepted', {
        kind: 'session',
        id: SESSION_ID,
      });
    }
    if (method === 'attachments.upload.begin') {
      return receipt(operationId, method, 'completed', {
        kind: 'upload',
        id: UPLOAD_ID,
      });
    }
    if (method === 'attachments.upload.status') {
      return {
        uploadId: UPLOAD_ID,
        state: this.committedBytes === PAYLOAD.byteLength ? 'open' : 'open',
        chunkSize: 60 * 1024,
        expiresAt: 1_800_000_900_000,
        maxBytes: 2 * 1024 * 1024,
        totalBytes: PAYLOAD.byteLength,
        committedBytes: this.committedBytes,
        ranges:
          this.committedBytes > 0
            ? [{ offset: 0, length: this.committedBytes }]
            : [],
        attachmentId: null,
      };
    }
    if (method === 'attachments.upload.complete') {
      this.completeCalls += 1;
      if (this.forceCompleteUnknown) {
        return receipt(operationId, method, 'outcome_unknown', undefined, {
          code: 'operation_outcome_unknown',
          messageKey: 'mobile.error.operation_outcome_unknown',
        });
      }
      assert.equal(params.totalBytes, PAYLOAD.byteLength);
      assert.equal(
        params.sha256,
        crypto.createHash('sha256').update(PAYLOAD).digest('hex'),
      );
      return receipt(operationId, method, 'completed', {
        kind: 'attachment',
        id: ATTACHMENT_ID,
      });
    }
    if (method === 'attachments.upload.cancel') {
      return receipt(operationId, method, 'completed', {
        kind: 'upload',
        id: UPLOAD_ID,
      });
    }
    if (method === 'operations.status') {
      if (this.operationStatusResponse === null) {
        throw new Error('operation status unavailable');
      }
      return this.operationStatusResponse;
    }
    throw new Error(`unexpected method ${method}`);
  }

  async sendBinary(payload: Uint8Array): Promise<void> {
    this.binaryFrames.push(Uint8Array.from(payload));
    const frame = decodeBinaryTransferFrame(payload);
    assert.equal(frame.transferId, UPLOAD_ID);
    assert.equal(frame.kind, 'upload');
    assert.equal(frame.offset, this.committedBytes);
    assert.deepEqual(
      frame.sha256,
      new Uint8Array(crypto.createHash('sha256').update(frame.payload).digest()),
    );
    this.committedBytes += frame.payload.byteLength;
  }
}

function platform(): ComposerPlatformAdapter {
  return {
    async pickAttachments() {
      return [];
    },
    async receiveSharedAttachments() {
      return [];
    },
    async shareAttachment() {
      return 'unsupported';
    },
    async startVoiceRecording() {
      throw new Error('voice unavailable');
    },
    async openAttachmentSource() {
      return {
        async read(offset, length) {
          assert.ok(offset >= 0 && length >= 1);
          assert.ok(offset + length <= PAYLOAD.byteLength);
          return Uint8Array.from(PAYLOAD.slice(offset, offset + length));
        },
        close() {},
      };
    },
  };
}

function controller(
  transport: FakeComposerTransport,
  options: { readonly snapshotState?: 'idle' | 'running' } = {},
) {
  const clientPlatform = platform();
  transport.snapshotOverride = options.snapshotState
    ? { sessionState: options.snapshotState }
    : null;
  let controllerOperation = 0;
  let clientOperation = 100;
  const client = createRealComposerGatewayClient(transport, {
    sessionId: SESSION_ID,
    platform: clientPlatform,
    createOperationId: () => makeOperationId(++clientOperation),
  });
  const instance = new ComposerController(client, clientPlatform, SESSION_ID, {
    createOperationId: () => makeOperationId(++controllerOperation),
    createLocalId: () => `local-${clientOperation}`,
  });
  return instance;
}

test('incremental SHA-256 matches standard vectors', () => {
  for (const input of ['', 'abc', 'a'.repeat(1000)]) {
    const bytes = new TextEncoder().encode(input);
    assert.equal(
      new ComposerSha256().update(bytes).digestHex(),
      crypto.createHash('sha256').update(bytes).digest('hex'),
    );
  }
  const split = new TextEncoder().encode('chunked-input');
  assert.equal(
    new ComposerSha256()
      .update(split.slice(0, 3))
      .update(split.slice(3, 9))
      .update(split.slice(9))
      .digestHex(),
    crypto.createHash('sha256').update(split).digest('hex'),
  );
});

test('real composer client streams binary chunks, verifies status, sends attachment id, and interrupts', async () => {
  const transport = new FakeComposerTransport();
  const instance = controller(transport);
  await instance.start();
  assert.equal(instance.getState().phase, 'ready');
  const picked = pickedImage({ sizeBytes: PAYLOAD.byteLength });
  assert.equal(
    await instance.attachPickedAttachments([picked]),
    true,
    JSON.stringify(instance.getState()),
  );
  assert.equal(transport.binaryFrames.length, 1);
  assert.equal(transport.committedBytes, PAYLOAD.byteLength);
  assert.equal(instance.getState().attachments[0]?.attachmentId, ATTACHMENT_ID);
  assert.equal(instance.setDraft('send over real gateway'), true);
  assert.equal(await instance.send(), true);
  const send = transport.requests.find((entry) => entry.method === 'sessions.send');
  assert.deepEqual(send?.params.attachmentIds, [ATTACHMENT_ID]);
  assert.equal(send?.params.text, 'send over real gateway');
  assert.equal(instance.getState().draft, '');
  await instance.dispose();

  const interruptTransport = new FakeComposerTransport();
  const running = controller(interruptTransport, { snapshotState: 'running' });
  await running.start();
  assert.equal(await running.interrupt(), true);
  const interrupt = interruptTransport.requests.find(
    (entry) => entry.method === 'sessions.interrupt',
  );
  assert.equal(interrupt?.params.sessionId, SESSION_ID);
  assert.match(interrupt?.operationId ?? '', /^[0-9a-f-]{36}$/);
  await running.dispose();
});

test('real composer client maps deterministic rejection and locks unknown finalize without replay', async () => {
  const rejectedTransport = new FakeComposerTransport();
  rejectedTransport.forceSendDeterministic = true;
  const rejected = controller(rejectedTransport);
  await rejected.start();
  rejected.setDraft('keep on deterministic failure');
  assert.equal(await rejected.send(), false);
  assert.equal(rejected.getState().operation.state, 'rejected');
  assert.equal(rejected.getState().draft, 'keep on deterministic failure');
  assert.equal(rejected.getState().unknownOperationIds.length, 0);
  await rejected.dispose();

  const unknownTransport = new FakeComposerTransport();
  unknownTransport.forceCompleteUnknown = true;
  const unknown = controller(unknownTransport);
  await unknown.start();
  assert.equal(await unknown.attachPickedAttachments([pickedImage({ sizeBytes: PAYLOAD.byteLength })]), false);
  assert.equal(unknown.getState().operation.state, 'outcome_unknown');
  assert.equal(unknown.getState().errorCode, 'operation_outcome_unknown');
  assert.equal(unknown.getState().unknownOperationIds.length, 1);
  assert.equal(unknownTransport.completeCalls, 1);
  assert.equal(unknown.setDraft('blocked after unknown upload finalize'), false);
  assert.equal(await unknown.send(), false);
  assert.equal(unknownTransport.completeCalls, 1);
  await unknown.refreshSession();
  assert.equal(unknown.getState().operation.state, 'outcome_unknown');
  assert.equal(unknownTransport.completeCalls, 1);
  await unknown.dispose();

  const revokedTransport = new FakeComposerTransport();
  revokedTransport.forceSendRevoked = true;
  const revoked = controller(revokedTransport);
  await revoked.start();
  revoked.setDraft('possible dispatch before revocation');
  assert.equal(await revoked.send(), false);
  assert.equal(revoked.getState().operation.state, 'outcome_unknown');
  assert.equal(revoked.getState().draft, 'possible dispatch before revocation');
  assert.equal(revoked.getState().unknownOperationIds.length, 1);
  await revoked.dispose();
});

test('real composer client validates authoritative operation status lookups', async () => {
  const transport = new FakeComposerTransport();
  const client = createRealComposerGatewayClient(transport, {
    sessionId: SESSION_ID,
    platform: platform(),
  });
  const operationId = makeOperationId(201);
  transport.operationStatusResponse = receipt(
    operationId,
    'sessions.send',
    'accepted',
  );
  assert.deepEqual(await client.resolveOperation?.({ operationId }), {
    operationId,
    state: 'accepted',
    errorCode: null,
  });

  transport.operationStatusResponse = {
    operationId,
    state: 'not_seen',
    safeToResendSameOperationId: true,
  };
  assert.deepEqual(await client.resolveOperation?.({ operationId }), {
    operationId,
    state: 'not_seen',
    errorCode: null,
  });

  transport.operationStatusResponse = receipt(
    makeOperationId(202),
    'sessions.send',
    'accepted',
  );
  await assert.rejects(
    client.resolveOperation?.({ operationId }) ?? Promise.resolve(null),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      (error as { code?: string }).code === 'operation_receipt_invalid',
  );
});
