import {
  checkTranscriptionResult,
  composerTextError,
  validateAttachmentReceipt,
  validatePickedAttachment,
  validateRecordedAudio,
} from './composerValidation';
import {
  isActiveVoicePhase,
  mergeVoiceTranscriptIntoDraft,
  voiceStartError,
} from './composerGuards';
import type {
  ComposerAttachment,
  ComposerAttachmentKind,
  ComposerErrorCode,
  ComposerGatewayClient,
  ComposerNoticeCode,
  ComposerPlatformAdapter,
  ComposerState,
  ComposerVoiceRecordingHandle,
  ComposerVoiceView,
  PickedComposerAttachment,
} from './types';
import { ComposerGatewayError } from './types';

function cancelVoiceHandle(
  handle: Pick<ComposerVoiceRecordingHandle, 'cancel'> | null | undefined,
): void {
  if (!handle || typeof handle.cancel !== 'function') return;
  try {
    void Promise.resolve(handle.cancel()).catch(() => undefined);
  } catch {
    // Cancellation is best effort even when a platform handle throws synchronously.
  }
}

export interface ComposerAttachmentHost {
  readonly client: ComposerGatewayClient;
  readonly platform: ComposerPlatformAdapter;
  readonly sessionId: string;
  getState(): ComposerState;
  setState(next: ComposerState): void;
  setError(errorCode: ComposerErrorCode): void;
  block(kind?: ComposerAttachmentKind): ComposerErrorCode | null;
  localMutationBlock(): ComposerErrorCode | null;
  nextLocalId(): string;
  isReady(): boolean;
  isDisposed(): boolean;
}

export class ComposerAttachmentRuntime {
  private readonly host: ComposerAttachmentHost;
  private readonly uploads = new Map<string, AbortController>();

  constructor(host: ComposerAttachmentHost) {
    this.host = host;
  }

  async pickAttachments(kind?: ComposerAttachmentKind): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    const block = this.host.block(kind);
    if (block) {
      this.host.setError(block);
      return false;
    }
    const snapshot = this.host.getState().snapshot!;
    const kinds = kind ? [kind] : [...snapshot.limits.allowedAttachmentKinds];
    const remaining = snapshot.limits.maxAttachments - this.host.getState().attachments.length;
    let picked: readonly PickedComposerAttachment[];
    try {
      picked = await this.host.platform.pickAttachments({ kinds, remaining });
    } catch {
      this.host.setError('attachment_pick_failed');
      return false;
    }
    if (this.host.isDisposed()) return false;
    if (!Array.isArray(picked)) {
      this.host.setError('attachment_pick_failed');
      return false;
    }
    if (picked.length === 0) return false;
    return this.attachPickedAttachments(picked);
  }

  async importSharedAttachments(): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    const block = this.host.block();
    if (block) {
      this.host.setError(block);
      return false;
    }
    const snapshot = this.host.getState().snapshot!;
    let picked: readonly PickedComposerAttachment[];
    try {
      picked = await this.host.platform.receiveSharedAttachments({
        kinds: [...snapshot.limits.allowedAttachmentKinds],
        remaining: snapshot.limits.maxAttachments - this.host.getState().attachments.length,
      });
    } catch {
      this.host.setError('attachment_pick_failed');
      return false;
    }
    if (this.host.isDisposed()) return false;
    if (!Array.isArray(picked)) {
      this.host.setError('attachment_pick_failed');
      return false;
    }
    if (picked.length === 0) return false;
    return this.attachPickedAttachments(picked);
  }

  async attachPickedAttachments(
    picked: readonly PickedComposerAttachment[],
  ): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    const block = this.host.block();
    if (block) {
      this.host.setError(block);
      return false;
    }
    const state = this.host.getState();
    const snapshot = state.snapshot!;
    if (!Array.isArray(picked) || picked.length === 0) {
      this.host.setError('attachment_invalid');
      return false;
    }
    const parsed: PickedComposerAttachment[] = [];
    for (const candidate of picked) {
      const valid = validatePickedAttachment(candidate);
      if (!valid) {
        this.host.setError('attachment_invalid');
        return false;
      }
      if (!snapshot.limits.allowedAttachmentKinds.includes(valid.kind)) {
        this.host.setError('attachment_kind_unsupported');
        return false;
      }
      if (valid.sizeBytes > snapshot.limits.maxAttachmentBytes) {
        this.host.setError('attachment_too_large');
        return false;
      }
      parsed.push(valid);
    }
    if (state.attachments.length + parsed.length > snapshot.limits.maxAttachments) {
      this.host.setError('attachment_limit');
      return false;
    }

    const entries: Array<{
      readonly entry: ComposerAttachment;
      readonly picked: PickedComposerAttachment;
      readonly controller: AbortController;
    }> = [];
    for (const attachment of parsed) {
      let uploadId = this.host.nextLocalId();
      let attempts = 0;
      while (
        (this.uploads.has(uploadId) ||
          this.host.getState().attachments.some((item) => item.uploadId === uploadId) ||
          entries.some((item) => item.entry.uploadId === uploadId)) &&
        attempts < 8
      ) {
        uploadId = this.host.nextLocalId();
        attempts += 1;
      }
      if (
        this.uploads.has(uploadId) ||
        this.host.getState().attachments.some((item) => item.uploadId === uploadId) ||
        entries.some((item) => item.entry.uploadId === uploadId)
      ) {
        this.host.setError('attachment_invalid');
        return false;
      }
      entries.push({
        entry: Object.freeze({
          uploadId,
          attachmentId: null,
          name: attachment.name,
          kind: attachment.kind,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          uploadState: 'uploading',
          errorCode: null,
        }),
        picked: attachment,
        controller: new AbortController(),
      });
    }
    this.host.setState({
      ...this.host.getState(),
      attachments: [...this.host.getState().attachments, ...entries.map((item) => item.entry)],
      errorCode: null,
      noticeCode: null,
    });
    for (const item of entries) this.uploads.set(item.entry.uploadId, item.controller);
    const results = await Promise.all(
      entries.map((item) =>
        this.uploadOne(item.entry.uploadId, item.picked, item.controller.signal),
      ),
    );
    return results.every(Boolean);
  }

  cancelUpload(uploadId: string): boolean {
    const entry = this.host.getState().attachments.find((item) => item.uploadId === uploadId);
    if (!entry || entry.uploadState !== 'uploading') return false;
    return this.removeAttachment(uploadId);
  }

  removeAttachment(uploadId: string): boolean {
    if (this.host.isDisposed()) return false;
    const block = this.host.localMutationBlock();
    if (block) {
      this.host.setError(block);
      return false;
    }
    const state = this.host.getState();
    const entry = state.attachments.find((item) => item.uploadId === uploadId);
    if (!entry) return false;
    if (entry.uploadState === 'uploading') {
      this.uploads.get(uploadId)?.abort();
    }
    const attachments = state.attachments.filter((item) => item.uploadId !== uploadId);
    this.host.setState({
      ...state,
      attachments,
      errorCode:
        state.errorCode === 'attachment_upload_failed' || state.errorCode === 'attachment_not_ready'
          ? null
          : state.errorCode,
    });
    return true;
  }

  async shareAttachment(uploadId: string): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    const state = this.host.getState();
    const entry = state.attachments.find((item) => item.uploadId === uploadId);
    if (!entry || entry.uploadState !== 'ready' || !entry.attachmentId) return false;
    let outcome: 'shared' | 'dismissed' | 'unsupported';
    try {
      outcome = await this.host.platform.shareAttachment({
        attachmentId: entry.attachmentId,
        name: entry.name,
        mimeType: entry.mimeType,
      });
    } catch {
      if (!this.host.isDisposed()) this.host.setError('attachment_share_failed');
      return false;
    }
    if (this.host.isDisposed()) return false;
    const noticeCode: ComposerNoticeCode | null =
      outcome === 'shared'
        ? 'attachment_shared'
        : outcome === 'dismissed'
          ? 'attachment_share_dismissed'
          : outcome === 'unsupported'
            ? 'attachment_share_unsupported'
            : null;
    if (!noticeCode) {
      this.host.setError('attachment_share_failed');
      return false;
    }
    this.host.setState({ ...this.host.getState(), noticeCode, errorCode: null });
    return true;
  }

  dispose(): void {
    for (const controller of this.uploads.values()) {
      try {
        controller.abort();
      } catch {
        // Abort is best effort during teardown.
      }
    }
    this.uploads.clear();
  }

  onConnectionLost(): boolean {
    if (this.uploads.size === 0) return false;
    for (const controller of this.uploads.values()) {
      try {
        controller.abort();
      } catch {
        // A transport adapter may already have torn down its abort listeners.
      }
    }
    this.uploads.clear();
    if (this.host.isDisposed()) return true;
    const state = this.host.getState();
    let changed = false;
    const attachments = state.attachments.map((item) => {
      if (item.uploadState !== 'uploading') return item;
      changed = true;
      return Object.freeze({
        ...item,
        uploadState: 'failed' as const,
        errorCode: 'attachment_canceled' as const,
      });
    });
    if (changed) this.host.setState({ ...state, attachments });
    return true;
  }

  private async uploadOne(
    uploadId: string,
    picked: PickedComposerAttachment,
    signal: AbortSignal,
  ): Promise<boolean> {
    try {
      const raw = await this.host.client.uploadAttachment(
        {
          uploadId,
          sessionId: this.host.sessionId,
          attachment: picked,
        },
        { signal },
      );
      if (this.host.isDisposed() || signal.aborted || !this.host.isReady()) return false;
      const state = this.host.getState();
      const entry = state.attachments.find((item) => item.uploadId === uploadId);
      if (!entry || entry.uploadState !== 'uploading') return false;
      const receipt = validateAttachmentReceipt(raw, picked);
      if (!receipt) {
        this.failAttachment(uploadId, 'attachment_upload_failed');
        return false;
      }
      const attachments = state.attachments.map((item) =>
        item.uploadId === uploadId
          ? Object.freeze({
              ...item,
              attachmentId: receipt.attachmentId,
              name: receipt.name,
              kind: receipt.kind,
              mimeType: receipt.mimeType,
              sizeBytes: receipt.sizeBytes,
              uploadState: 'ready' as const,
              errorCode: null,
            })
          : item,
      );
      this.host.setState({
        ...state,
        attachments,
        errorCode: state.errorCode === 'attachment_upload_failed' ? null : state.errorCode,
      });
      return true;
    } catch (error) {
      if (error instanceof ComposerGatewayError && error.outcomeUnknown) {
        const current = this.host.getState();
        const attachments = current.attachments.map((item) =>
          item.uploadId === uploadId
            ? Object.freeze({
                ...item,
                uploadState: 'failed' as const,
                errorCode: 'attachment_upload_failed' as const,
              })
            : item,
        );
        const unknownOperationIds =
          error.operationId && !current.unknownOperationIds.includes(error.operationId)
            ? [...current.unknownOperationIds, error.operationId]
            : current.unknownOperationIds;
        this.host.setState({
          ...current,
          attachments,
          operation: {
            kind: null,
            operationId: null,
            state: 'outcome_unknown',
            errorCode: 'operation_outcome_unknown',
          },
          errorCode: 'operation_outcome_unknown',
          unknownOperationIds,
        });
        return false;
      }
      if (!signal.aborted && !this.host.isDisposed() && this.host.isReady()) {
        this.failAttachment(uploadId, 'attachment_upload_failed');
      }
      return false;
    } finally {
      this.uploads.delete(uploadId);
    }
  }

  private failAttachment(
    uploadId: string,
    errorCode: 'attachment_upload_failed' | 'attachment_canceled',
  ): void {
    if (this.host.isDisposed()) return;
    const state = this.host.getState();
    const attachments = state.attachments.map((item) =>
      item.uploadId === uploadId
        ? Object.freeze({ ...item, uploadState: 'failed' as const, errorCode })
        : item,
    );
    this.host.setState({ ...state, attachments, errorCode: 'attachment_upload_failed' });
  }
}

export interface ComposerVoiceHost {
  readonly client: ComposerGatewayClient;
  readonly platform: ComposerPlatformAdapter;
  readonly sessionId: string;
  getState(): ComposerState;
  setState(next: ComposerState): void;
  block(): ComposerErrorCode | null;
  nextOperationId(): string | null;
  isDisposed(): boolean;
}

export class ComposerVoiceRuntime {
  private readonly host: ComposerVoiceHost;
  private run = 0;
  private recording: ComposerVoiceRecordingHandle | null = null;

  constructor(host: ComposerVoiceHost) {
    this.host = host;
  }

  async startVoice(): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    if (isActiveVoicePhase(this.host.getState().voice.status)) return false;
    const block = this.host.block();
    if (block) {
      const state = this.host.getState();
      this.host.setState({
        ...state,
        voice: { status: 'rejected', errorCode: block },
        errorCode: block,
      });
      return false;
    }
    const snapshot = this.host.getState().snapshot!;
    const run = ++this.run;
    this.host.setState({
      ...this.host.getState(),
      voice: { status: 'starting', errorCode: null },
      errorCode: null,
      noticeCode: null,
    });
    let handle: ComposerVoiceRecordingHandle;
    try {
      handle = await this.host.platform.startVoiceRecording({
        maxDurationMs: snapshot.limits.maxRecordingMs,
      });
    } catch (cause) {
      if (!this.isCurrentRun(run)) return false;
      const errorCode = voiceStartError(cause);
      this.setFailure('rejected', errorCode);
      return false;
    }
    if (
      !handle ||
      typeof handle.stop !== 'function' ||
      typeof handle.cancel !== 'function'
    ) {
      if (handle && typeof handle.cancel === 'function') {
        cancelVoiceHandle(handle);
      }
      if (this.isCurrentRun(run)) this.setFailure('rejected', 'voice_start_failed');
      return false;
    }
    if (!this.isCurrentRun(run)) {
      cancelVoiceHandle(handle);
      return false;
    }
    this.recording = handle;
    this.host.setState({
      ...this.host.getState(),
      voice: { status: 'recording', errorCode: null },
      errorCode: null,
    });
    return true;
  }

  async stopVoice(): Promise<boolean> {
    const state = this.host.getState();
    if (this.host.isDisposed() || state.voice.status !== 'recording' || !this.recording) {
      return false;
    }
    const snapshot = state.snapshot;
    if (!snapshot) return false;
    const run = this.run;
    const handle = this.recording;
    this.recording = null;
    this.host.setState({
      ...state,
      voice: { status: 'transcribing', errorCode: null },
      errorCode: null,
    });
    let rawAudio: unknown;
    try {
      rawAudio = await handle.stop();
    } catch {
      if (this.isCurrentRun(run)) this.setFailure('rejected', 'voice_record_failed');
      return false;
    }
    if (!this.isCurrentRun(run)) return false;
    const audio = validateRecordedAudio(rawAudio);
    if (!audio) {
      this.setFailure('rejected', 'voice_transcript_invalid');
      return false;
    }
    if (audio.durationMs > snapshot.limits.maxRecordingMs) {
      this.setFailure('rejected', 'voice_too_long');
      return false;
    }
    const operationId = this.host.nextOperationId();
    if (!operationId) {
      this.setFailure('rejected', 'operation_id_unavailable');
      return false;
    }
    let rawResult: unknown;
    try {
      rawResult = await this.host.client.transcribeVoice({
        operationId,
        sessionId: this.host.sessionId,
        audioToken: audio.audioToken,
        durationMs: audio.durationMs,
        sizeBytes: audio.sizeBytes,
      });
    } catch {
      if (this.isCurrentRun(run)) {
        this.setFailure('outcome_unknown', 'voice_transcribe_outcome_unknown');
      }
      return false;
    }
    if (!this.isCurrentRun(run)) return false;
    const checked = checkTranscriptionResult(rawResult, { operationId });
    if (checked.reason === 'invalid_text') {
      this.setFailure('rejected', 'voice_transcript_invalid');
      return false;
    }
    const result = checked.result;
    if (!result || result.state === 'outcome_unknown') {
      this.setFailure('outcome_unknown', 'voice_transcribe_outcome_unknown');
      return false;
    }
    if (result.state === 'rejected') {
      const errorCode: ComposerErrorCode =
        result.errorCode === 'provider_unsupported' ||
        result.errorCode === 'unsupported_capability'
          ? 'voice_unsupported'
          : 'voice_transcribe_rejected';
      this.setFailure('rejected', errorCode);
      return false;
    }
    if (result.state !== 'completed') return false;
    const currentDraft = this.host.getState().draft;
    const merged = mergeVoiceTranscriptIntoDraft(currentDraft, result.text);
    if (merged.length > snapshot.limits.maxTextLength) {
      this.setFailure('rejected', 'voice_transcript_too_long');
      return false;
    }
    if (composerTextError(merged, snapshot.limits.maxTextLength, { allowEmpty: false })) {
      this.setFailure('rejected', 'voice_transcript_invalid');
      return false;
    }
    this.host.setState({
      ...this.host.getState(),
      draft: merged,
      voice: { status: 'idle', errorCode: null },
      errorCode: null,
      noticeCode: null,
    });
    return true;
  }

  cancelVoice(): boolean {
    if (this.host.isDisposed() || !isActiveVoicePhase(this.host.getState().voice.status)) {
      return false;
    }
    this.run += 1;
    const handle = this.recording;
    this.recording = null;
    cancelVoiceHandle(handle);
    this.host.setState({
      ...this.host.getState(),
      voice: { status: 'canceled', errorCode: null },
      errorCode: null,
    });
    return true;
  }

  dismissVoice(): boolean {
    const state = this.host.getState();
    if (this.host.isDisposed() || isActiveVoicePhase(state.voice.status)) return false;
    this.host.setState({
      ...state,
      voice: { status: 'idle', errorCode: null },
      errorCode: state.errorCode === state.voice.errorCode ? null : state.errorCode,
    });
    return true;
  }

  onConnectionLost(): ComposerVoiceView | null {
    if (!isActiveVoicePhase(this.host.getState().voice.status)) return null;
    this.run += 1;
    const handle = this.recording;
    this.recording = null;
    cancelVoiceHandle(handle);
    return Object.freeze({ status: 'rejected', errorCode: 'offline_no_queue' });
  }

  dispose(): void {
    this.run += 1;
    const handle = this.recording;
    this.recording = null;
    cancelVoiceHandle(handle);
  }

  private isCurrentRun(run: number): boolean {
    return !this.host.isDisposed() && run === this.run;
  }

  private setFailure(
    status: Extract<ComposerVoiceView['status'], 'rejected' | 'error' | 'outcome_unknown'>,
    errorCode: ComposerErrorCode,
  ): void {
    if (this.host.isDisposed()) return;
    this.host.setState({
      ...this.host.getState(),
      voice: { status, errorCode },
      errorCode,
    });
  }
}
