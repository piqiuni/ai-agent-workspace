import type {
  ComposerAttachmentKind,
  ComposerConnectionState,
  ComposerErrorCode,
  ComposerOperationPhase,
  ComposerPhase,
  ComposerSnapshot,
  ComposerState,
  ComposerVoiceView,
} from './types';

export const UNCERTAIN_RECEIPT_CODES = new Set([
  'deadline_exceeded',
  'transport_unavailable',
  'operation_in_progress',
  'operation_outcome_unknown',
  'operation_history_expired',
]);

export function isPendingOperationPhase(phase: ComposerOperationPhase): boolean {
  return phase === 'submitting' || phase === 'awaiting_receipt';
}

export function isActiveVoicePhase(status: ComposerVoiceView['status']): boolean {
  return status === 'starting' || status === 'recording' || status === 'transcribing';
}

export function voiceStartError(cause: unknown): ComposerErrorCode {
  const code =
    cause && typeof cause === 'object' && 'code' in cause
      ? String((cause as { readonly code?: unknown }).code ?? '').toLocaleLowerCase()
      : '';
  const name = cause instanceof Error ? cause.name.toLocaleLowerCase() : '';
  return /permission|denied|notallowed|security/.test(`${code} ${name}`)
    ? 'voice_permission_denied'
    : 'voice_start_failed';
}

export function mergeVoiceTranscriptIntoDraft(existing: string, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return existing;
  if (!existing) return clean;
  return /\s$/.test(existing) ? `${existing}${clean}` : `${existing} ${clean}`;
}

export function writeBlockCode(
  state: ComposerState,
  connection: ComposerConnectionState,
): ComposerErrorCode | null {
  if (state.phase === 'offline' || connection === 'offline') return 'offline_no_queue';
  if (state.refreshing) return 'session_unavailable';
  if (
    state.phase === 'loading' ||
    state.phase === 'idle' ||
    state.phase === 'error' ||
    !state.snapshot
  ) {
    return 'session_unavailable';
  }
  if (
    state.unknownOperationIds.length > 0 ||
    state.operation.state === 'outcome_unknown'
  ) {
    return 'unknown_write_blocked';
  }
  if (isPendingOperationPhase(state.operation.state)) return 'operation_in_progress';
  return null;
}

export function sendBlockCode(
  state: ComposerState,
  connection: ComposerConnectionState,
): ComposerErrorCode | null {
  const base = writeBlockCode(state, connection);
  if (base) return base;
  if (isActiveVoicePhase(state.voice.status)) return 'operation_in_progress';
  const snapshot = state.snapshot!;
  if (snapshot.capabilities.send === 'unknown') return 'capability_unknown';
  if (snapshot.capabilities.send === 'unsupported') return 'send_unsupported';
  if (state.draft.length > snapshot.limits.maxTextLength) return 'draft_too_long';
  if (snapshot.sessionState === 'running') return 'session_running';
  if (snapshot.sessionState === 'waiting') return 'session_waiting';
  if (snapshot.sessionState === 'outcome-unknown') return 'unknown_write_blocked';
  return null;
}

export function interruptBlockCode(
  state: ComposerState,
  connection: ComposerConnectionState,
): ComposerErrorCode | null {
  const base = writeBlockCode(state, connection);
  if (base) return base;
  if (isActiveVoicePhase(state.voice.status)) return 'operation_in_progress';
  const snapshot = state.snapshot!;
  if (state.operation.kind === 'interrupt' && state.operation.state === 'accepted') {
    return 'operation_in_progress';
  }
  if (snapshot.capabilities.interrupt === 'unknown') return 'capability_unknown';
  if (snapshot.capabilities.interrupt === 'unsupported') return 'interrupt_unsupported';
  if (snapshot.sessionState !== 'running') return 'interrupt_unsupported';
  return null;
}

export function localMutationBlock(state: ComposerState): ComposerErrorCode | null {
  if (state.unknownOperationIds.length > 0 || state.operation.state === 'outcome_unknown') {
    return 'unknown_write_blocked';
  }
  if (isPendingOperationPhase(state.operation.state)) return 'operation_in_progress';
  return null;
}

export function attachmentBlockCode(
  state: ComposerState,
  connection: ComposerConnectionState,
  kind?: ComposerAttachmentKind,
): ComposerErrorCode | null {
  const base = writeBlockCode(state, connection);
  if (base) return base;
  if (isActiveVoicePhase(state.voice.status)) return 'operation_in_progress';
  const snapshot = state.snapshot!;
  if (snapshot.capabilities.attachments === 'unknown') return 'capability_unknown';
  if (snapshot.capabilities.attachments === 'unsupported') return 'attachments_unsupported';
  if (snapshot.limits.allowedAttachmentKinds.length === 0) return 'attachments_unsupported';
  if (snapshot.limits.maxAttachments <= state.attachments.length) return 'attachment_limit';
  if (kind && !snapshot.limits.allowedAttachmentKinds.includes(kind)) {
    return 'attachment_kind_unsupported';
  }
  return null;
}

export function voiceBlockCode(
  state: ComposerState,
  connection: ComposerConnectionState,
): ComposerErrorCode | null {
  if (state.phase === 'offline' || connection === 'offline') return 'offline_no_queue';
  const base = writeBlockCode(state, connection);
  if (base) return base;
  if (isActiveVoicePhase(state.voice.status)) return 'operation_in_progress';
  const snapshot = state.snapshot!;
  if (snapshot.capabilities.voice === 'unknown') return 'capability_unknown';
  if (snapshot.capabilities.voice === 'unsupported') return 'voice_unsupported';
  return null;
}

export function modelOverride(
  state: ComposerState,
  snapshot: ComposerSnapshot,
): string | null {
  if (
    snapshot.capabilities.modelSelection !== 'supported' ||
    !state.selectedModelId ||
    state.selectedModelId === snapshot.modelId
  ) {
    return null;
  }
  return state.selectedModelId;
}

export function permissionOverride(
  state: ComposerState,
  snapshot: ComposerSnapshot,
): string | null {
  if (
    snapshot.capabilities.permissionSelection !== 'supported' ||
    !state.selectedPermissionId ||
    state.selectedPermissionId === snapshot.permissionId
  ) {
    return null;
  }
  return state.selectedPermissionId;
}

export function rejectedOperationErrorCode(
  kind: 'send' | 'interrupt',
  rawCode: string | null,
): ComposerErrorCode {
  const code = rawCode?.toLocaleLowerCase();
  if (code === 'session_busy') return 'session_running';
  if (code === 'provider_unsupported' || code === 'unsupported_capability') {
    return kind === 'send' ? 'send_unsupported' : 'interrupt_unsupported';
  }
  return kind === 'send' ? 'send_rejected' : 'interrupt_rejected';
}

export function composerPhaseForConnection(
  state: ComposerState,
  connection: ComposerConnectionState,
): ComposerPhase {
  if (connection === 'offline') return 'offline';
  if (connection === 'loading') return 'loading';
  if (connection === 'error') return 'error';
  return state.snapshot ? 'ready' : 'loading';
}
