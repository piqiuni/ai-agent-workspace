import type { RunsGatewaySource } from './connectGatewaySource';
import type { RunsErrorCode, RunsState } from './types';

export type RunsScreenPhase =
  | 'loading'
  | 'ready'
  | 'empty'
  | 'offline'
  | 'revoked'
  | 'error'
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'unknown'
  | 'no-gateway';

export interface RunsScreenModel {
  readonly phase: RunsScreenPhase;
  readonly cached: boolean;
  readonly resyncing: boolean;
  readonly errorCode: RunsErrorCode | null;
  readonly sourceReason: string | null;
  readonly sourceErrorCode: string | null;
}

const LOADING_REASONS = new Set([
  'initializing',
  'connecting',
  'authenticating',
  'reconnecting',
  'pairing-pending',
]);

function hasContent(state: RunsState): boolean {
  const projection = state.projection;
  return Boolean(
    projection &&
      (projection.tasks.length > 0 ||
        projection.delegations.length > 0 ||
        projection.swarms.length > 0 ||
        projection.truncated),
  );
}

function allCapabilitiesSupported(state: RunsState): boolean {
  const capabilities = state.projection?.capabilities;
  return Boolean(
    capabilities &&
      capabilities.tasks === 'supported' &&
      capabilities.delegations === 'supported' &&
      capabilities.swarms === 'supported',
  );
}

export function buildRunsScreenModel(
  source: RunsGatewaySource,
  via: RunsState,
): RunsScreenModel {
  if (source.state === 'not-ready') {
    if (
      (source.reason === 'offline' || source.reason === 'suspended') &&
      via.cached &&
      via.projection !== null
    ) {
      return Object.freeze({
        phase: 'ready',
        cached: true,
        resyncing: false,
        errorCode: via.errorCode,
        sourceReason: source.reason,
        sourceErrorCode: source.errorCode,
      });
    }
    const phase: RunsScreenPhase =
      LOADING_REASONS.has(source.reason)
        ? 'loading'
        : source.reason === 'offline' || source.reason === 'suspended'
          ? 'offline'
          : source.reason === 'revoked' ||
              source.reason === 'auth-rejected'
            ? 'revoked'
            : source.reason === 'permission-denied'
              ? 'permission-denied'
              : source.reason === 'unsupported'
                ? 'unsupported'
                : source.reason === 'incompatible'
                  ? 'incompatible'
                  : source.reason === 'unknown'
                    ? 'unknown'
                  : source.reason === 'no-gateway'
                    ? 'no-gateway'
                    : 'error';
    return Object.freeze({
      phase,
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: source.reason,
      sourceErrorCode: source.errorCode,
    });
  }

  const content = hasContent(via);
  const projected = via.projection !== null;
  if (via.phase === 'revoked') {
    return Object.freeze({
      phase: 'revoked',
      cached: false,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'offline') {
    return Object.freeze({
      phase: projected ? 'ready' : 'offline',
      cached: projected,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'resyncing') {
    return Object.freeze({
      phase: projected ? 'ready' : 'loading',
      cached: projected,
      resyncing: projected,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'stale') {
    return Object.freeze({
      phase: projected ? 'ready' : 'error',
      cached: projected,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'error' || via.phase === 'disposed') {
    return Object.freeze({
      phase: 'error',
      cached: content,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'unsupported') {
    return Object.freeze({
      phase: 'unsupported',
      cached: false,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'permission-denied') {
    return Object.freeze({
      phase: 'permission-denied',
      cached: false,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'unknown') {
    return Object.freeze({
      phase: 'unknown',
      cached: false,
      resyncing: false,
      errorCode: via.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'empty') {
    return Object.freeze({
      phase: allCapabilitiesSupported(via) ? 'empty' : 'ready',
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (via.phase === 'ready') {
    return Object.freeze({
      phase:
        content || !allCapabilitiesSupported(via) ? 'ready' : 'empty',
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  return Object.freeze({
    phase: 'loading',
    cached: content,
    resyncing: false,
    errorCode: null,
    sourceReason: null,
    sourceErrorCode: null,
  });
}
