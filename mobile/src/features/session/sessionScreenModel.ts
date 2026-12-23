import type { SessionSummary } from '../../domain/types';
import { findSession } from '../../domain/viewModels';
import type { WorkErrorCode, WorkState } from '../work/types';
import type {
  GatewaySource,
  GatewaySourceNotReadyReason,
} from './gatewaySource';
import type {
  SessionStageErrorCode,
  SessionStageState,
} from './types';
import { sourceReasonForWorkError } from '../../shared/sourceTerminal';

export type SessionScreenPhase =
  | 'not-found'
  | 'loading'
  | 'offline'
  | 'error'
  | 'revoked'
  | 'ready';

export interface SessionStageScreenModel {
  readonly phase: SessionScreenPhase;
  readonly session: SessionSummary | null;
  readonly cached: boolean;
  readonly resyncing: boolean;
  readonly errorCode: SessionStageErrorCode | WorkErrorCode | null;
  readonly sourceReason: GatewaySourceNotReadyReason | null;
  readonly sourceErrorCode: string | null;
  readonly fixtureControls: boolean;
  readonly stageErrorCode: SessionStageErrorCode | null;
  readonly historyErrorCode: SessionStageErrorCode | null;
}

const PROGRESS_NOT_READY_REASONS = new Set<GatewaySourceNotReadyReason>([
  'initializing',
  'connecting',
  'authenticating',
  'reconnecting',
  'pairing-pending',
  'suspended',
]);

const NON_RECONNECTABLE_SOURCE_REASONS = new Set([
  'incompatible',
  'unsupported',
  'permission-denied',
  'revoked',
  'auth-rejected',
  'unknown',
]);

export function canReconnectSessionModel(model: SessionStageScreenModel): boolean {
  return (
    model.phase === 'offline' ||
    (model.phase === 'error' &&
      (model.sourceReason === null ||
        !NON_RECONNECTABLE_SOURCE_REASONS.has(model.sourceReason)))
  );
}

function model(
  input: Omit<SessionStageScreenModel, 'stageErrorCode' | 'historyErrorCode'> &
    Partial<Pick<SessionStageScreenModel, 'stageErrorCode' | 'historyErrorCode'>>,
): SessionStageScreenModel {
  return Object.freeze({
    stageErrorCode: null,
    historyErrorCode: null,
    ...input,
  });
}

export function buildSessionStageScreenModel(input: {
  readonly sessionId: string | null;
  readonly source: GatewaySource;
  readonly workState: WorkState;
  readonly stageState: SessionStageState;
}): SessionStageScreenModel {
  const { sessionId, source, workState, stageState } = input;
  const offlineCache =
    source.state === 'not-ready' &&
    source.reason === 'offline' &&
    source.previousIdentity !== null &&
    (workState.cached || workState.hosts.length > 0 || stageState.items.length > 0);
  if (source.state === 'not-ready' && !offlineCache) {
    if (PROGRESS_NOT_READY_REASONS.has(source.reason)) {
      return model({
        phase: 'loading',
        session: null,
        cached: false,
        resyncing: false,
        errorCode: null,
        sourceReason: source.reason,
        sourceErrorCode: source.errorCode,
        fixtureControls: false,
      });
    }
    const phase: SessionScreenPhase =
      source.reason === 'offline'
        ? 'offline'
        : source.reason === 'revoked' || source.reason === 'auth-rejected'
          ? 'revoked'
          : 'error';
    return model({
      phase,
      session: null,
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: source.reason,
      sourceErrorCode: source.errorCode,
      fixtureControls: false,
    });
  }

  const fixtureControls =
    source.state === 'ready' &&
    source.fixtureControls &&
    source.identity.mode === 'fixture';
  const session = sessionId ? findSession(workState.hosts, sessionId) : null;
  if (session) {
    const phase: SessionScreenPhase =
      stageState.phase === 'revoked' || workState.phase === 'revoked'
        ? 'revoked'
        : 'ready';
    const cached =
      phase === 'ready' &&
      (stageState.cached ||
        workState.cached ||
        stageState.phase === 'offline' ||
        workState.phase === 'offline' ||
        source.state === 'not-ready');
    return model({
      phase,
      session,
      cached,
      resyncing: phase === 'ready' && stageState.phase === 'resyncing',
      errorCode: stageState.errorCode ?? (workState.phase === 'revoked' ? 'authorization_revoked' : null),
      sourceReason: null,
      sourceErrorCode: null,
      fixtureControls,
      stageErrorCode: stageState.errorCode,
      historyErrorCode: stageState.historyErrorCode,
    });
  }

  if (!sessionId) {
    return model({
      phase: 'not-found',
      session: null,
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: null,
      sourceErrorCode: null,
      fixtureControls,
    });
  }
  if (workState.phase === 'revoked') {
    return model({
      phase: 'revoked',
      session: null,
      cached: false,
      resyncing: false,
      errorCode: 'authorization_revoked',
      sourceReason: null,
      sourceErrorCode: null,
      fixtureControls,
    });
  }
  if (workState.phase === 'idle' || workState.phase === 'loading') {
    return model({
      phase: 'loading',
      session: null,
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: null,
      sourceErrorCode: null,
      fixtureControls,
    });
  }
  if (workState.phase === 'error') {
    const sourceReason = sourceReasonForWorkError(workState.errorCode);
    return model({
      phase: 'error',
      session: null,
      cached: false,
      resyncing: false,
      errorCode: workState.errorCode,
      sourceReason,
      sourceErrorCode: workState.errorCode,
      fixtureControls,
    });
  }
  if (workState.phase === 'offline' && !workState.cached) {
    return model({
      phase: 'offline',
      session: null,
      cached: false,
      resyncing: false,
      errorCode: workState.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
      fixtureControls,
    });
  }
  if (workState.phase === 'resyncing' && workState.revision === 0) {
    return model({
      phase: 'loading',
      session: null,
      cached: false,
      resyncing: true,
      errorCode: workState.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
      fixtureControls,
    });
  }
  return model({
    phase: 'not-found',
    session: null,
    cached: workState.cached,
    resyncing: false,
    errorCode: null,
    sourceReason: null,
    sourceErrorCode: null,
    fixtureControls,
  });
}
