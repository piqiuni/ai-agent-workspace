import type {
  ComposerAttachmentReceipt,
  ComposerCancelInput,
  ComposerCancelReceipt,
  ComposerGatewayClient,
  ComposerInterruptInput,
  ComposerOperationResolution,
  ComposerOperationReceipt,
  ComposerPlatformAdapter,
  ComposerRecordedAudio,
  ComposerSendInput,
  ComposerSnapshot,
  ComposerTranscribeInput,
  ComposerTranscriptionResult,
  ComposerUploadInput,
  ComposerVoiceRecordingHandle,
  PickedComposerAttachment,
} from '../src/features/composer/types';

export function makeOperationId(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 0xffffffffffff) {
    throw new RangeError('operation sequence out of range');
  }
  return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
}

export function mediaToken(sequence: number): string {
  return `${sequence % 2 === 1 ? '_-' : '--'}${sequence
    .toString()
    .padStart(30, '0')}`;
}

export function makeSnapshot(overrides: Partial<ComposerSnapshot> = {}): ComposerSnapshot {
  const base: ComposerSnapshot = {
    sessionId: 'session-test',
    sessionState: 'idle',
    provider: 'codex',
    providerLabel: 'Codex',
    modelId: 'model-a',
    modelLabel: 'Model A',
    permissionId: 'perm-read',
    permissionLabel: 'Read only',
    models: [
      { id: 'model-a', label: 'Model A', available: true },
      { id: 'model-b', label: 'Model B', available: true },
      { id: 'model-off', label: 'Offline model', available: false },
    ],
    permissions: [
      { id: 'perm-read', label: 'Read only', detail: 'Inspect files.' },
      { id: 'perm-work', label: 'Workspace', detail: 'Edit the workspace.' },
    ],
    capabilities: {
      send: 'supported',
      interrupt: 'supported',
      cancelPending: 'supported',
      attachments: 'supported',
      voice: 'supported',
      modelSelection: 'supported',
      permissionSelection: 'supported',
    },
    limits: {
      maxTextLength: 120,
      maxAttachments: 2,
      maxAttachmentBytes: 10_000,
      maxRecordingMs: 5_000,
      allowedAttachmentKinds: ['image', 'file'],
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

export function pickedImage(
  overrides: Partial<PickedComposerAttachment> = {},
): PickedComposerAttachment {
  return {
    sourceToken: 'pick-token-1',
    name: 'photo.png',
    kind: 'image',
    mimeType: 'image/png',
    sizeBytes: 1_024,
    ...overrides,
  };
}

export function pickedFile(
  overrides: Partial<PickedComposerAttachment> = {},
): PickedComposerAttachment {
  return {
    sourceToken: 'pick-token-2',
    name: 'notes.txt',
    kind: 'file',
    mimeType: 'text/plain',
    sizeBytes: 512,
    ...overrides,
  };
}

export function acceptedReceipt(operationId: string): ComposerOperationReceipt {
  return {
    operationId,
    state: 'accepted',
    errorCode: null,
    safeToResendSameOperationId: false,
  };
}

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class FakeComposerClient implements ComposerGatewayClient {
  snapshot: ComposerSnapshot = makeSnapshot();
  readonly loadCalls: string[] = [];
  readonly sendCalls: ComposerSendInput[] = [];
  readonly interruptCalls: ComposerInterruptInput[] = [];
  readonly cancelCalls: ComposerCancelInput[] = [];
  readonly uploadCalls: ComposerUploadInput[] = [];
  readonly transcribeCalls: ComposerTranscribeInput[] = [];
  disposeCalls = 0;
  loadHandler: (sessionId: string) => Promise<ComposerSnapshot> = async () => this.snapshot;
  sendHandler: (input: ComposerSendInput) => Promise<ComposerOperationReceipt> = async (input) =>
    acceptedReceipt(input.operationId);
  interruptHandler: (input: ComposerInterruptInput) => Promise<ComposerOperationReceipt> =
    async (input) => acceptedReceipt(input.operationId);
  resolveOperationHandler:
    | ((input: { readonly operationId: string }) => Promise<ComposerOperationResolution>)
    | null = null;
  cancelHandler: (input: ComposerCancelInput) => Promise<ComposerCancelReceipt> = async (input) => ({
    operationId: input.operationId,
    state: 'canceled',
    errorCode: null,
  });
  uploadHandler: (
    input: ComposerUploadInput,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<ComposerAttachmentReceipt> = async (input) => ({
    attachmentId: mediaToken(this.uploadCalls.length),
    name: input.attachment.name,
    kind: input.attachment.kind,
    mimeType: input.attachment.mimeType,
    sizeBytes: input.attachment.sizeBytes,
  });
  transcribeHandler: (input: ComposerTranscribeInput) => Promise<ComposerTranscriptionResult> =
    async (input) => ({
      operationId: input.operationId,
      state: 'completed',
      text: 'voice text',
      errorCode: null,
      safeToResendSameOperationId: false,
    });

  async loadSnapshot(sessionId: string): Promise<ComposerSnapshot> {
    this.loadCalls.push(sessionId);
    return this.loadHandler(sessionId);
  }

  send(input: ComposerSendInput): Promise<ComposerOperationReceipt> {
    this.sendCalls.push(input);
    return this.sendHandler(input);
  }

  interrupt(input: ComposerInterruptInput): Promise<ComposerOperationReceipt> {
    this.interruptCalls.push(input);
    return this.interruptHandler(input);
  }

  resolveOperation(input: {
    readonly operationId: string;
  }): Promise<ComposerOperationResolution> {
    if (!this.resolveOperationHandler) {
      return Promise.reject(new Error('operation status unavailable'));
    }
    return this.resolveOperationHandler(input);
  }

  cancelPending(input: ComposerCancelInput): Promise<ComposerCancelReceipt> {
    this.cancelCalls.push(input);
    return this.cancelHandler(input);
  }

  uploadAttachment(
    input: ComposerUploadInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ComposerAttachmentReceipt> {
    this.uploadCalls.push(input);
    return this.uploadHandler(input, options);
  }

  transcribeVoice(input: ComposerTranscribeInput): Promise<ComposerTranscriptionResult> {
    this.transcribeCalls.push(input);
    return this.transcribeHandler(input);
  }

  dispose(): void {
    this.disposeCalls += 1;
  }
}

export class FakeComposerPlatform implements ComposerPlatformAdapter {
  readonly pickCalls: Array<{
    readonly kinds: readonly ('image' | 'file')[];
    readonly remaining: number;
  }> = [];
  readonly sharedCalls: Array<{
    readonly kinds: readonly ('image' | 'file')[];
    readonly remaining: number;
  }> = [];
  readonly shareCalls: Array<{
    readonly attachmentId: string;
    readonly name: string;
    readonly mimeType: string;
  }> = [];
  readonly startRecordingCalls: Array<{ readonly maxDurationMs: number }> = [];
  pickQueue: Array<readonly PickedComposerAttachment[] | Error> = [];
  sharedQueue: Array<readonly PickedComposerAttachment[] | Error> = [];
  shareHandler: (
    input: { readonly attachmentId: string; readonly name: string; readonly mimeType: string },
  ) => Promise<'shared' | 'dismissed' | 'unsupported'> = async () => 'shared';
  startRecordingHandler: (
    input: { readonly maxDurationMs: number },
  ) => Promise<ComposerVoiceRecordingHandle> = async () => {
    return {
      async stop() {
        return { audioToken: 'audio-token-1', durationMs: 1_200, sizeBytes: 2_048 };
      },
      cancel() {},
    };
  };
  stopResult: ComposerRecordedAudio = {
    audioToken: 'audio-token-1',
    durationMs: 1_200,
    sizeBytes: 2_048,
  };
  stopError: Error | null = null;
  recordingCancelCalls = 0;

  async pickAttachments(input: {
    readonly kinds: readonly ('image' | 'file')[];
    readonly remaining: number;
  }) {
    this.pickCalls.push(input);
    const next = this.pickQueue.shift();
    if (next instanceof Error) throw next;
    return next ?? [pickedImage()];
  }

  async receiveSharedAttachments(input: {
    readonly kinds: readonly ('image' | 'file')[];
    readonly remaining: number;
  }) {
    this.sharedCalls.push(input);
    const next = this.sharedQueue.shift();
    if (next instanceof Error) throw next;
    return next ?? [pickedFile({ sourceToken: 'shared-token-1', name: 'shared.txt' })];
  }

  async shareAttachment(input: {
    readonly attachmentId: string;
    readonly name: string;
    readonly mimeType: string;
  }) {
    this.shareCalls.push(input);
    return this.shareHandler(input);
  }

  async startVoiceRecording(input: { readonly maxDurationMs: number }) {
    this.startRecordingCalls.push(input);
    const custom = await this.startRecordingHandler(input);
    const platform = this;
    return {
      async stop() {
        if (platform.stopError) throw platform.stopError;
        return platform.stopResult;
      },
      cancel() {
        platform.recordingCancelCalls += 1;
        return custom.cancel();
      },
    };
  }
}
