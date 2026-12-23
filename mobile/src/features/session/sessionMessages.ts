import type { SessionStatus } from '../../domain/types';
import type { SessionStageCopy } from './sessionCopy';
import type { SessionStageScreenModel } from './sessionScreenModel';
import type { SessionStageErrorCode, SessionStageState } from './types';

export interface SessionStageNotice {
  readonly key: string;
  readonly text: string;
  readonly tone: 'info' | 'warning' | 'danger' | 'success';
}

export function sessionStatusLabel(copy: SessionStageCopy, status: SessionStatus): string {
  switch (status) {
    case 'running':
      return copy.status.running;
    case 'waiting':
      return copy.status.waiting;
    case 'completed':
      return copy.status.completed;
    case 'failed':
      return copy.status.failed;
    case 'idle':
      return copy.status.idle;
    case 'outcome-unknown':
      return copy.status.outcomeUnknown;
  }
}

export function sessionRouteStateCopy(
  copy: SessionStageCopy,
  model: SessionStageScreenModel,
): { readonly title: string; readonly body: string } | null {
  if (model.phase === 'ready') return null;
  if (model.phase === 'not-found') {
    return { title: copy.notFoundTitle, body: copy.notFoundBody };
  }
  if (model.phase === 'loading') {
    if (model.sourceReason === 'pairing-pending') {
      return { title: copy.pairingPendingTitle, body: copy.pairingPendingBody };
    }
    if (model.sourceReason === 'suspended') {
      return { title: copy.suspendedTitle, body: copy.suspendedBody };
    }
    return { title: copy.loadingTitle, body: copy.loadingBody };
  }
  if (model.phase === 'offline') {
    return { title: copy.offlineTitle, body: copy.offlineBody };
  }
  if (model.phase === 'revoked') {
    return model.sourceReason === 'auth-rejected'
      ? { title: copy.authRejectedTitle, body: copy.authRejectedBody }
      : { title: copy.revokedTitle, body: copy.revokedBody };
  }
  if (model.sourceReason === 'incompatible') {
    return { title: copy.incompatibleTitle, body: copy.incompatibleBody };
  }
  if (model.sourceReason === 'unsupported') {
    return { title: copy.unsupportedTitle, body: copy.unsupportedBody };
  }
  if (model.sourceReason === 'permission-denied') {
    return { title: copy.permissionTitle, body: copy.permissionBody };
  }
  if (model.sourceReason === 'no-provider') {
    return { title: copy.noSourceTitle, body: copy.noSourceBody };
  }
  if (model.sourceReason === 'unknown') {
    return { title: copy.unknownTitle, body: copy.unknownBody };
  }
  return { title: copy.errorTitle, body: copy.errorBody };
}

export function sessionTranscriptErrorCopy(
  copy: SessionStageCopy,
  errorCode: SessionStageErrorCode | null,
): { readonly title: string; readonly body: string } {
  if (errorCode === 'permission_denied') {
    return { title: copy.permissionTitle, body: copy.permissionBody };
  }
  if (errorCode === 'unsupported') {
    return { title: copy.unsupportedTitle, body: copy.unsupportedBody };
  }
  if (errorCode === 'incompatible') {
    return { title: copy.incompatibleTitle, body: copy.incompatibleBody };
  }
  if (errorCode === 'unknown_result' || errorCode === 'source_unavailable') {
    return { title: copy.unknownTitle, body: copy.unknownBody };
  }
  return { title: copy.errorTitle, body: copy.errorBody };
}

function resyncNoticeText(
  copy: SessionStageCopy,
  errorCode: SessionStageErrorCode | null,
): { key: string; text: string } {
  if (errorCode === 'event_gap') return { key: 'gap', text: copy.gapNotice };
  if (errorCode === 'event_epoch_mismatch') {
    return { key: 'epoch', text: copy.epochNotice };
  }
  if (errorCode === 'ack_failed') return { key: 'ack', text: copy.ackFailed };
  if (
    errorCode === 'malformed_event' ||
    errorCode === 'malformed_snapshot' ||
    errorCode === 'event_stream_mismatch'
  ) {
    return { key: 'invalid', text: copy.invalidUpdate };
  }
  return { key: 'resync', text: copy.resyncNotice };
}

export function sessionStageNotices(
  copy: SessionStageCopy,
  model: SessionStageScreenModel,
  state: SessionStageState,
): readonly SessionStageNotice[] {
  if (model.phase !== 'ready') return Object.freeze([]);
  const notices: SessionStageNotice[] = [];
  const seen = new Set<string>();
  const push = (notice: SessionStageNotice) => {
    if (seen.has(notice.key)) return;
    seen.add(notice.key);
    notices.push(notice);
  };

  if (state.phase === 'revoked') {
    push({ key: 'revoked', text: copy.revokedBody, tone: 'danger' });
  } else if (state.phase === 'resyncing') {
    const notice = resyncNoticeText(copy, state.errorCode);
    push({ ...notice, tone: 'warning' });
  } else if (state.phase === 'offline' || model.cached) {
    push({
      key: 'offline',
      text: state.errorCode === 'stream_closed' ? copy.streamClosed : copy.offlineNotice,
      tone: 'warning',
    });
    if (
      state.phase === 'offline' &&
      state.errorCode !== null &&
      state.errorCode !== 'subscription_failed' &&
      state.errorCode !== 'stream_closed'
    ) {
      push({ key: 'stale', text: copy.staleSnapshot, tone: 'danger' });
    }
  }

  if (state.historyErrorCode) {
    const text =
      state.historyErrorCode === 'history_limit_reached' ||
      state.historyErrorCode === 'history_no_progress'
        ? copy.historyLimit
        : copy.historyFailed;
    push({ key: 'history', text, tone: 'warning' });
  }
  return Object.freeze(notices);
}
