import type { ProviderId, SessionStatus } from '../../domain/types';
import type { ComposerUnknownWriteGuard } from './unknownWriteGuard';

export type ComposerCapabilityState = 'supported' | 'unsupported' | 'unknown';
export type ComposerAttachmentKind = 'image' | 'file';

export interface ComposerModelOption {
  readonly id: string;
  readonly label: string;
  readonly available: boolean;
}

export interface ComposerPermissionOption {
  readonly id: string;
  readonly label: string;
  readonly detail: string | null;
}

export interface ComposerCapabilities {
  readonly send: ComposerCapabilityState;
  readonly interrupt: ComposerCapabilityState;
  readonly cancelPending: ComposerCapabilityState;
  readonly attachments: ComposerCapabilityState;
  readonly voice: ComposerCapabilityState;
  readonly modelSelection: ComposerCapabilityState;
  readonly permissionSelection: ComposerCapabilityState;
}

export interface ComposerLimits {
  readonly maxTextLength: number;
  readonly maxAttachments: number;
  readonly maxAttachmentBytes: number;
  readonly maxRecordingMs: number;
  readonly allowedAttachmentKinds: readonly ComposerAttachmentKind[];
}

export interface ComposerSnapshot {
  readonly sessionId: string;
  readonly sessionState: SessionStatus;
  readonly provider: ProviderId;
  readonly providerLabel: string;
  readonly modelId: string;
  readonly modelLabel: string;
  readonly permissionId: string;
  readonly permissionLabel: string;
  readonly models: readonly ComposerModelOption[];
  readonly permissions: readonly ComposerPermissionOption[];
  readonly capabilities: ComposerCapabilities;
  readonly limits: ComposerLimits;
}

export interface PickedComposerAttachment {
  /** Opaque native adapter handle. Raw local paths never enter controller state. */
  readonly sourceToken: string;
  readonly name: string;
  readonly kind: ComposerAttachmentKind;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface ComposerAttachmentReceipt {
  readonly attachmentId: string;
  readonly name: string;
  readonly kind: ComposerAttachmentKind;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export type ComposerAttachmentUploadState = 'uploading' | 'ready' | 'failed';

export interface ComposerAttachment {
  readonly uploadId: string;
  readonly attachmentId: string | null;
  readonly name: string;
  readonly kind: ComposerAttachmentKind;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly uploadState: ComposerAttachmentUploadState;
  readonly errorCode: 'attachment_upload_failed' | 'attachment_canceled' | null;
}

export type ComposerErrorCode =
  | 'snapshot_invalid'
  | 'offline_no_queue'
  | 'capability_unknown'
  | 'send_unsupported'
  | 'interrupt_unsupported'
  | 'cancel_unsupported'
  | 'session_running'
  | 'session_waiting'
  | 'session_unavailable'
  | 'empty_draft'
  | 'draft_invalid'
  | 'draft_too_long'
  | 'attachment_limit'
  | 'attachment_too_large'
  | 'attachment_kind_unsupported'
  | 'attachment_invalid'
  | 'attachment_pick_failed'
  | 'attachments_unsupported'
  | 'attachment_not_ready'
  | 'attachment_upload_failed'
  | 'attachment_share_failed'
  | 'voice_unsupported'
  | 'voice_permission_denied'
  | 'voice_start_failed'
  | 'voice_record_failed'
  | 'voice_too_long'
  | 'voice_transcript_too_long'
  | 'voice_transcript_invalid'
  | 'voice_transcribe_rejected'
  | 'voice_transcribe_outcome_unknown'
  | 'send_rejected'
  | 'interrupt_rejected'
  | 'cancel_not_allowed'
  | 'operation_in_progress'
  | 'operation_id_unavailable'
  | 'operation_outcome_unknown'
  | 'operation_receipt_invalid'
  | 'unknown_write_blocked';

export type ComposerNoticeCode =
  | 'attachment_shared'
  | 'attachment_share_dismissed'
  | 'attachment_share_unsupported';

export interface ComposerResourceRef {
  readonly kind: string;
  readonly id: string;
}

export type ComposerReceiptState =
  | 'accepted'
  | 'completed'
  | 'rejected'
  | 'outcome_unknown';

export type ComposerOperationResolutionState =
  | 'not_seen'
  | 'in_progress'
  | ComposerReceiptState;

export interface ComposerOperationResolution {
  readonly operationId: string;
  readonly state: ComposerOperationResolutionState;
  readonly errorCode: string | null;
}

export interface ComposerOperationReceipt {
  readonly operationId: string;
  readonly state: ComposerReceiptState;
  readonly errorCode: string | null;
  readonly safeToResendSameOperationId: false;
  readonly resultRef?: ComposerResourceRef;
}

export type ComposerCancelReceiptState =
  | 'canceled'
  | 'not_cancelable'
  | 'outcome_unknown';

export interface ComposerCancelReceipt {
  readonly operationId: string;
  readonly state: ComposerCancelReceiptState;
  readonly errorCode: string | null;
}

export type ComposerTranscriptionResult =
  | {
      readonly operationId: string;
      readonly state: 'completed';
      readonly text: string;
      readonly errorCode: null;
      readonly safeToResendSameOperationId: false;
    }
  | {
      readonly operationId: string;
      readonly state: 'rejected' | 'outcome_unknown';
      readonly text: null;
      readonly errorCode: string;
      readonly safeToResendSameOperationId: false;
    };

export interface ComposerSendInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly text: string;
  readonly attachmentIds: readonly string[];
  readonly modelId: string | null;
  readonly permissionId: string | null;
}

export interface ComposerInterruptInput {
  readonly operationId: string;
  readonly sessionId: string;
}

export interface ComposerCancelInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly kind: ComposerOperationKind;
}

export interface ComposerUploadInput {
  readonly uploadId: string;
  readonly sessionId: string;
  readonly attachment: PickedComposerAttachment;
}

export interface ComposerTranscribeInput {
  readonly operationId: string;
  readonly sessionId: string;
  readonly audioToken: string;
  readonly durationMs: number;
  readonly sizeBytes: number;
}

export interface ComposerGatewayClient {
  loadSnapshot(sessionId: string): Promise<ComposerSnapshot>;
  send(input: ComposerSendInput): Promise<ComposerOperationReceipt>;
  interrupt(input: ComposerInterruptInput): Promise<ComposerOperationReceipt>;
  resolveOperation?(input: {
    readonly operationId: string;
  }): Promise<ComposerOperationResolution>;
  cancelPending(input: ComposerCancelInput): Promise<ComposerCancelReceipt>;
  uploadAttachment(
    input: ComposerUploadInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<ComposerAttachmentReceipt>;
  transcribeVoice(input: ComposerTranscribeInput): Promise<ComposerTranscriptionResult>;
  dispose?(): void;
}

export interface ComposerRecordedAudio {
  readonly audioToken: string;
  readonly durationMs: number;
  readonly sizeBytes: number;
}

export interface ComposerAttachmentSource {
  read(
    offset: number,
    length: number,
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  close(): void | Promise<void>;
}

export class ComposerGatewayError extends Error {
  readonly code: string;
  readonly outcomeUnknown: boolean;
  readonly operationId: string | null;

  constructor(input: {
    readonly code: string;
    readonly outcomeUnknown?: boolean;
    readonly operationId?: string | null;
  }) {
    super(input.code);
    this.name = 'ComposerGatewayError';
    this.code = input.code;
    this.outcomeUnknown = input.outcomeUnknown === true;
    this.operationId = input.operationId ?? null;
  }
}

export interface ComposerVoiceRecordingHandle {
  stop(): Promise<ComposerRecordedAudio>;
  cancel(): void | Promise<void>;
}

export interface ComposerPlatformAdapter {
  pickAttachments(input: {
    readonly kinds: readonly ComposerAttachmentKind[];
    readonly remaining: number;
  }): Promise<readonly PickedComposerAttachment[]>;
  receiveSharedAttachments(input: {
    readonly kinds: readonly ComposerAttachmentKind[];
    readonly remaining: number;
  }): Promise<readonly PickedComposerAttachment[]>;
  shareAttachment(input: {
    readonly attachmentId: string;
    readonly name: string;
    readonly mimeType: string;
  }): Promise<'shared' | 'dismissed' | 'unsupported'>;
  startVoiceRecording(input: {
    readonly maxDurationMs: number;
  }): Promise<ComposerVoiceRecordingHandle>;
  openAttachmentSource?(input: {
    readonly sourceToken: string;
    readonly sizeBytes: number;
  }): Promise<ComposerAttachmentSource>;
}

export type ComposerConnectionState = 'ready' | 'loading' | 'offline' | 'error';
export type ComposerPhase = 'idle' | 'loading' | 'ready' | 'offline' | 'error' | 'disposed';

export type ComposerOperationKind = 'send' | 'interrupt';
export type ComposerOperationPhase =
  | 'idle'
  | 'submitting'
  | 'awaiting_receipt'
  | 'accepted'
  | 'completed'
  | 'canceled'
  | 'rejected'
  | 'outcome_unknown';

export interface ComposerOperationView {
  readonly kind: ComposerOperationKind | null;
  readonly operationId: string | null;
  readonly state: ComposerOperationPhase;
  readonly errorCode: ComposerErrorCode | null;
}

export type ComposerVoicePhase =
  | 'idle'
  | 'starting'
  | 'recording'
  | 'transcribing'
  | 'canceled'
  | 'rejected'
  | 'error'
  | 'outcome_unknown';

export interface ComposerVoiceView {
  readonly status: ComposerVoicePhase;
  readonly errorCode: ComposerErrorCode | null;
}

export interface ComposerState {
  readonly phase: ComposerPhase;
  readonly refreshing: boolean;
  readonly snapshot: ComposerSnapshot | null;
  readonly draft: string;
  readonly selectedModelId: string | null;
  readonly selectedPermissionId: string | null;
  readonly attachments: readonly ComposerAttachment[];
  readonly operation: ComposerOperationView;
  readonly voice: ComposerVoiceView;
  readonly noticeCode: ComposerNoticeCode | null;
  readonly errorCode: ComposerErrorCode | null;
  readonly unknownOperationIds: readonly string[];
}

export interface ComposerControllerOptions {
  readonly connection?: ComposerConnectionState;
  readonly createOperationId?: () => string;
  readonly createLocalId?: () => string;
  readonly unknownWriteGuard?: ComposerUnknownWriteGuard;
}

export const INITIAL_COMPOSER_OPERATION: ComposerOperationView = Object.freeze({
  kind: null,
  operationId: null,
  state: 'idle',
  errorCode: null,
});

export const INITIAL_COMPOSER_VOICE: ComposerVoiceView = Object.freeze({
  status: 'idle',
  errorCode: null,
});

export const INITIAL_COMPOSER_STATE: ComposerState = Object.freeze({
  phase: 'idle',
  refreshing: false,
  snapshot: null,
  draft: '',
  selectedModelId: null,
  selectedPermissionId: null,
  attachments: Object.freeze([]),
  operation: INITIAL_COMPOSER_OPERATION,
  voice: INITIAL_COMPOSER_VOICE,
  noticeCode: null,
  errorCode: null,
  unknownOperationIds: Object.freeze([]),
});
