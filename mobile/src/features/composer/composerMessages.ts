import type { AppCopy } from '../../i18n/copy';
import type {
  ComposerErrorCode,
  ComposerLimits,
  ComposerSnapshot,
  ComposerState,
} from './types';

export type ComposerNoticeTone = 'info' | 'warning' | 'danger' | 'success';

export interface ComposerNoticeView {
  readonly id: string;
  readonly tone: ComposerNoticeTone;
  readonly text: string;
}

const ERROR_KEYS: Readonly<Record<ComposerErrorCode, keyof AppCopy['sessionComposer']>> = {
  snapshot_invalid: 'snapshotInvalid',
  offline_no_queue: 'offlineDraft',
  capability_unknown: 'capabilityUnknown',
  send_unsupported: 'sendUnsupported',
  interrupt_unsupported: 'interruptUnsupported',
  cancel_unsupported: 'cancelUnsupported',
  session_running: 'sessionRunning',
  session_waiting: 'sessionWaiting',
  session_unavailable: 'sessionUnavailable',
  empty_draft: 'emptyDraft',
  draft_invalid: 'draftInvalid',
  draft_too_long: 'draftTooLong',
  attachment_limit: 'attachmentLimit',
  attachment_too_large: 'attachmentTooLarge',
  attachment_kind_unsupported: 'attachmentKindUnsupported',
  attachment_invalid: 'attachmentInvalid',
  attachment_pick_failed: 'attachmentPickFailed',
  attachments_unsupported: 'attachmentsUnsupported',
  attachment_not_ready: 'attachmentNotReady',
  attachment_upload_failed: 'attachmentUploadFailed',
  attachment_share_failed: 'attachmentShareFailed',
  voice_unsupported: 'voiceUnsupported',
  voice_permission_denied: 'voicePermissionDenied',
  voice_start_failed: 'voiceStartFailed',
  voice_record_failed: 'voiceRecordFailed',
  voice_too_long: 'voiceTooLong',
  voice_transcript_too_long: 'voiceTranscriptTooLong',
  voice_transcript_invalid: 'voiceTranscriptInvalid',
  voice_transcribe_rejected: 'voiceTranscribeRejected',
  voice_transcribe_outcome_unknown: 'voiceTranscribeOutcomeUnknown',
  send_rejected: 'sendRejected',
  interrupt_rejected: 'interruptRejected',
  cancel_not_allowed: 'cancelNotAllowed',
  operation_in_progress: 'operationInProgress',
  operation_id_unavailable: 'operationIdUnavailable',
  operation_outcome_unknown: 'operationOutcomeUnknown',
  operation_receipt_invalid: 'operationReceiptInvalid',
  unknown_write_blocked: 'unknownWriteBlocked',
};

function replaceToken(template: string, token: string, value: string): string {
  return template.split(token).join(value);
}

export function formatComposerBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes >= 1024 * 1024) {
    const value = bytes / (1024 * 1024);
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    const value = bytes / 1024;
    return `${Number.isInteger(value) ? value : value.toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatAttachmentLimits(copy: AppCopy, limits: ComposerLimits): string {
  let text = replaceToken(copy.sessionComposer.attachmentLimits, '{count}', String(limits.maxAttachments));
  text = replaceToken(text, '{size}', formatComposerBytes(limits.maxAttachmentBytes));
  return text;
}

export function composerErrorMessage(
  copy: AppCopy,
  errorCode: ComposerErrorCode,
  snapshot: ComposerSnapshot | null,
): string {
  const key = ERROR_KEYS[errorCode];
  let text = copy.sessionComposer[key];
  if (errorCode === 'attachment_limit' && snapshot) {
    text = replaceToken(text, '{count}', String(snapshot.limits.maxAttachments));
  }
  if (errorCode === 'attachment_too_large' && snapshot) {
    text = replaceToken(
      text,
      '{size}',
      formatComposerBytes(snapshot.limits.maxAttachmentBytes),
    );
  }
  return text;
}

function operationNotice(copy: AppCopy, state: ComposerState): ComposerNoticeView | null {
  const operation = state.operation;
  if (!operation.kind) return null;
  const isSend = operation.kind === 'send';
  if (operation.state === 'accepted') {
    return {
      id: 'operation',
      tone: 'success',
      text: copy.sessionComposer[isSend ? 'sendAccepted' : 'interruptAccepted'],
    };
  }
  if (operation.state === 'completed') {
    return {
      id: 'operation',
      tone: 'success',
      text: copy.sessionComposer[isSend ? 'sendCompleted' : 'interruptCompleted'],
    };
  }
  if (operation.state === 'canceled') {
    return {
      id: 'operation',
      tone: 'info',
      text: copy.sessionComposer[isSend ? 'sendCanceled' : 'interruptCanceled'],
    };
  }
  if (operation.state === 'rejected' || operation.state === 'outcome_unknown') {
    const fallback: ComposerErrorCode = isSend ? 'send_rejected' : 'interrupt_rejected';
    return {
      id: 'operation',
      tone: 'danger',
      text: composerErrorMessage(
        copy,
        operation.errorCode ?? fallback,
        state.snapshot,
      ),
    };
  }
  return null;
}

export function composerNotices(copy: AppCopy, state: ComposerState): ComposerNoticeView[] {
  const notices: ComposerNoticeView[] = [];
  const seen = new Set<string>();
  const add = (id: string, tone: ComposerNoticeTone, text: string): void => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    notices.push({ id, tone, text });
  };

  if (state.phase === 'offline') {
    add('offline', 'warning', copy.sessionComposer.offlineDraft);
  }

  const operation = operationNotice(copy, state);
  if (operation) add(operation.id, operation.tone, operation.text);

  const voiceActive =
    state.voice.status === 'starting' ||
    state.voice.status === 'recording' ||
    state.voice.status === 'transcribing';
  if (state.voice.status === 'starting') {
    add('voice', 'info', copy.sessionComposer.voiceStarting);
  } else if (state.voice.status === 'recording') {
    add('voice', 'warning', copy.sessionComposer.voiceRecording);
  } else if (state.voice.status === 'transcribing') {
    add('voice', 'info', copy.sessionComposer.voiceTranscribing);
  } else if (state.voice.status === 'canceled') {
    add('voice', 'info', copy.sessionComposer.voiceCanceled);
  } else if (
    state.voice.status === 'rejected' ||
    state.voice.status === 'error' ||
    state.voice.status === 'outcome_unknown'
  ) {
    add(
      'voice',
      'danger',
      composerErrorMessage(
        copy,
        state.voice.errorCode ?? 'voice_start_failed',
        state.snapshot,
      ),
    );
  }

  if (state.noticeCode === 'attachment_shared') {
    add('attachment-share', 'success', copy.sessionComposer.attachmentShared);
  } else if (state.noticeCode === 'attachment_share_dismissed') {
    add('attachment-share', 'info', copy.sessionComposer.attachmentShareDismissed);
  } else if (state.noticeCode === 'attachment_share_unsupported') {
    add('attachment-share', 'warning', copy.sessionComposer.attachmentShareUnsupported);
  }

  if (state.errorCode) {
    const duplicateOperation =
      state.operation.errorCode === state.errorCode &&
      (state.operation.state === 'rejected' || state.operation.state === 'outcome_unknown');
    const duplicateVoice =
      !voiceActive &&
      state.voice.errorCode === state.errorCode &&
      state.voice.status !== 'idle';
    const duplicateOffline =
      state.phase === 'offline' && state.errorCode === 'offline_no_queue';
    if (!duplicateOperation && !duplicateVoice && !duplicateOffline) {
      add(
        'error',
        state.errorCode === 'draft_too_long' || state.errorCode === 'cancel_not_allowed'
          ? 'warning'
          : 'danger',
        composerErrorMessage(copy, state.errorCode, state.snapshot),
      );
    }
  }

  if (state.unknownOperationIds.length > 0 && !operation) {
    add('unknown', 'danger', copy.sessionComposer.operationOutcomeUnknown);
  }

  const snapshot = state.snapshot;
  const pending =
    state.operation.state === 'submitting' || state.operation.state === 'awaiting_receipt';
  if (
    state.phase === 'ready' &&
    snapshot &&
    !pending &&
    state.unknownOperationIds.length === 0
  ) {
    if (snapshot.sessionState === 'waiting') {
      add('session-hint', 'warning', copy.sessionComposer.sessionWaiting);
    } else if (snapshot.sessionState === 'outcome-unknown') {
      add('session-hint', 'warning', copy.sessionComposer.unknownWriteBlocked);
    } else if (
      snapshot.sessionState === 'running' &&
      snapshot.capabilities.interrupt !== 'supported'
    ) {
      add(
        'session-hint',
        'warning',
        snapshot.capabilities.interrupt === 'unknown'
          ? copy.sessionComposer.capabilityUnknown
          : copy.sessionComposer.interruptUnsupported,
      );
    } else if (
      snapshot.sessionState !== 'running' &&
      snapshot.capabilities.send !== 'supported'
    ) {
      add(
        'session-hint',
        'warning',
        snapshot.capabilities.send === 'unknown'
          ? copy.sessionComposer.capabilityUnknown
          : copy.sessionComposer.sendUnsupported,
      );
    }
  }

  return notices;
}
