import type { GatewaySource } from '../connect';
import type { MobileModelAttemptState, MobileModelPhase } from './types';

export type DirectAssistantErrorNotice =
  | 'rejected'
  | 'inProgress'
  | 'outcomeUnknown'
  | 'unavailable'
  | 'invalid'
  | 'permission'
  | 'unsupported'
  | 'incompatible'
  | 'offline'
  | 'unknown';

export type DirectAssistantTerminalGuidance =
  | 'revoked'
  | 'authRejected'
  | 'incompatible';

export type DirectAssistantSourceGuidance =
  | DirectAssistantTerminalGuidance
  | 'permission'
  | 'unsupported'
  | 'unknown'
  | 'offline'
  | 'loading'
  | 'noGateway'
  | 'error';

export interface DirectAssistantScreenModel {
  readonly busy: boolean;
  readonly editable: boolean;
  readonly canSend: boolean;
  readonly showRecovery: boolean;
  readonly recoveryNotice: 'inProgress' | 'outcomeUnknown' | 'offline' | null;
  readonly recoveryAction: 'checkStatus' | 'resume' | null;
  readonly errorNotice: DirectAssistantErrorNotice | null;
  readonly terminalGuidance: DirectAssistantTerminalGuidance | null;
  readonly sourceGuidance: DirectAssistantSourceGuidance | null;
}

export function buildDirectAssistantScreenModel(input: {
  readonly sourceMode: GatewaySource['mode'];
  readonly sourceReason?: string | null;
  readonly sourceErrorCode?: string | null;
  readonly phase: MobileModelPhase;
  readonly attemptState: MobileModelAttemptState | null;
  readonly errorCode: string | null;
  readonly pendingOperation: boolean;
  readonly hasSelectedModel: boolean;
  readonly draft: string;
}): DirectAssistantScreenModel {
  const gatewayReady = input.sourceMode === 'real-ready' || input.sourceMode === 'demo';
  const terminalGuidance = terminalGuidanceFor(input.sourceMode, input.sourceReason);
  const sourceGuidance = sourceGuidanceFor(
    input.sourceMode,
    input.sourceReason,
    input.sourceErrorCode,
  );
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
      (input.phase === 'error' &&
        (input.pendingOperation ||
          input.errorCode === 'model_catalog_offline' ||
          input.errorCode === 'model_catalog_unknown')));
  const recoveryNotice = !showRecovery
    ? null
    : input.phase === 'error' && input.pendingOperation
      ? input.errorCode === 'model_operation_in_progress'
        ? 'inProgress'
        : 'outcomeUnknown'
      : input.sourceMode === 'real-ready' &&
          input.errorCode === 'model_catalog_unknown'
        ? 'outcomeUnknown'
        : 'offline';
  const recoveryAction = !showRecovery
    ? null
    : input.phase === 'error' &&
        (input.pendingOperation || input.errorCode === 'model_catalog_unknown')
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
    sourceGuidance,
  });
}

function terminalGuidanceFor(
  sourceMode: GatewaySource['mode'],
  sourceReason: string | null | undefined,
): DirectAssistantTerminalGuidance | null {
  if (sourceMode !== 'real-not-ready') return null;
  if (sourceReason === 'revoked') return 'revoked';
  if (sourceReason === 'auth-rejected') return 'authRejected';
  if (sourceReason === 'incompatible') return 'incompatible';
  return null;
}

function sourceGuidanceFor(
  sourceMode: GatewaySource['mode'],
  sourceReason: string | null | undefined,
  sourceErrorCode: string | null | undefined,
): DirectAssistantSourceGuidance | null {
  if (sourceMode !== 'real-not-ready') return null;
  const reason = sourceErrorCode ?? sourceReason ?? null;
  if (reason === 'revoked') return 'revoked';
  if (reason === 'auth-rejected') return 'authRejected';
  if (reason === 'incompatible') return 'incompatible';
  if (reason === 'permission-denied') return 'permission';
  if (reason === 'unsupported' || reason === 'unsupported-capability' || reason === 'unsupported-method') {
    return 'unsupported';
  }
  if (reason === 'unknown') return 'unknown';
  if (reason === 'offline' || reason === 'transport-unavailable') return 'offline';
  if (reason === 'no-gateway' || reason === 'no-provider') return 'noGateway';
  if (
    reason === 'initializing' ||
    reason === 'connecting' ||
    reason === 'authenticating' ||
    reason === 'reconnecting' ||
    reason === 'pairing-pending' ||
    reason === 'suspended'
  ) {
    return 'loading';
  }
  return 'error';
}

function errorNoticeFor(
  phase: MobileModelPhase,
  errorCode: string | null,
): DirectAssistantErrorNotice | null {
  if (errorCode === 'model_send_rejected') return 'rejected';
  if (errorCode === 'model_operation_in_progress') return 'inProgress';
  if (phase !== 'error') return null;
  if (errorCode === 'model_send_outcome_unknown') return 'outcomeUnknown';
  if (errorCode === 'model_catalog_permission_denied') return 'permission';
  if (errorCode === 'model_catalog_unsupported') return 'unsupported';
  if (errorCode === 'model_catalog_incompatible') return 'incompatible';
  if (errorCode === 'model_catalog_offline') return 'offline';
  if (errorCode === 'model_catalog_unknown') return 'unknown';
  if (errorCode === 'model_catalog_unavailable') return 'unavailable';
  return 'invalid';
}
