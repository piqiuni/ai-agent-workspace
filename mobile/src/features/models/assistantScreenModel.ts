import type { GatewaySource, GatewaySourceNotReadyReason } from '../connect';
import type { MobileModelAttemptState, MobileModelPhase } from './types';

export type DirectAssistantErrorNotice =
  | 'rejected'
  | 'inProgress'
  | 'outcomeUnknown'
  | 'unavailable'
  | 'invalid';

export type DirectAssistantTerminalGuidance =
  | 'revoked'
  | 'authRejected'
  | 'incompatible';

export interface DirectAssistantScreenModel {
  readonly busy: boolean;
  readonly editable: boolean;
  readonly canSend: boolean;
  readonly showRecovery: boolean;
  readonly recoveryNotice: 'inProgress' | 'outcomeUnknown' | 'offline' | null;
  readonly recoveryAction: 'checkStatus' | 'resume' | null;
  readonly errorNotice: DirectAssistantErrorNotice | null;
  readonly terminalGuidance: DirectAssistantTerminalGuidance | null;
}

export function buildDirectAssistantScreenModel(input: {
  readonly sourceMode: GatewaySource['mode'];
  readonly sourceReason?: GatewaySourceNotReadyReason | null;
  readonly phase: MobileModelPhase;
  readonly attemptState: MobileModelAttemptState | null;
  readonly errorCode: string | null;
  readonly pendingOperation: boolean;
  readonly hasSelectedModel: boolean;
  readonly draft: string;
}): DirectAssistantScreenModel {
  const gatewayReady = input.sourceMode === 'real-ready';
  const terminalGuidance = terminalGuidanceFor(input.sourceMode, input.sourceReason);
  const busy =
    input.attemptState === 'queued' || input.attemptState === 'in_flight';
  const editable =
    terminalGuidance === null && gatewayReady && input.phase === 'ready' && !busy;
  const canSend =
    editable &&
    !input.pendingOperation &&
    input.hasSelectedModel &&
    input.draft.trim().length > 0;
  const showRecovery =
    terminalGuidance === null &&
    (input.phase === 'offline' ||
      input.sourceMode === 'real-not-ready' ||
      (input.phase === 'error' && input.pendingOperation));
  const recoveryNotice = !showRecovery
    ? null
    : input.phase === 'error' && input.pendingOperation
      ? input.errorCode === 'model_operation_in_progress'
        ? 'inProgress'
        : 'outcomeUnknown'
      : 'offline';
  const recoveryAction = !showRecovery
    ? null
    : input.phase === 'error' && input.pendingOperation
      ? 'checkStatus'
      : 'resume';
  const errorNotice = errorNoticeFor(input.phase, input.errorCode);
  return Object.freeze({
    busy,
    editable,
    canSend,
    showRecovery,
    recoveryNotice,
    recoveryAction,
    errorNotice,
    terminalGuidance,
  });
}

function terminalGuidanceFor(
  sourceMode: GatewaySource['mode'],
  sourceReason: GatewaySourceNotReadyReason | null | undefined,
): DirectAssistantTerminalGuidance | null {
  if (sourceMode !== 'real-not-ready') return null;
  if (sourceReason === 'revoked') return 'revoked';
  if (sourceReason === 'auth-rejected') return 'authRejected';
  if (sourceReason === 'incompatible') return 'incompatible';
  return null;
}

function errorNoticeFor(
  phase: MobileModelPhase,
  errorCode: string | null,
): DirectAssistantErrorNotice | null {
  if (errorCode === 'model_send_rejected') return 'rejected';
  if (errorCode === 'model_operation_in_progress') return 'inProgress';
  if (phase !== 'error') return null;
  if (errorCode === 'model_send_outcome_unknown') return 'outcomeUnknown';
  if (errorCode === 'model_catalog_unavailable') return 'unavailable';
  return 'invalid';
}
