import type { GatewaySource } from '../session/gatewaySource';
import type { WorkErrorCode, WorkState } from './types';

export type WorkScreenPhase =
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

export interface WorkScreenModel {
  readonly phase: WorkScreenPhase;
  readonly cached: boolean;
  readonly resyncing: boolean;
  readonly errorCode: WorkErrorCode | null;
  readonly sourceReason: string | null;
  readonly sourceErrorCode: string | null;
}

const LOADING_REASONS = new Set([
  'initializing',
  'connecting',
  'authenticating',
  'reconnecting',
  'pairing-pending',
  'suspended',
]);

export function buildWorkScreenModel(
  source: GatewaySource,
  workState: WorkState,
): WorkScreenModel {
  if (source.state === 'not-ready') {
    if (
      source.reason === 'offline' &&
      source.previousIdentity !== null &&
      workState.cached &&
      workState.hosts.length > 0
    ) {
      return Object.freeze({
        phase: 'ready',
        cached: true,
        resyncing: false,
        errorCode: workState.errorCode,
        sourceReason: source.reason,
        sourceErrorCode: source.errorCode,
      });
    }
    const phase: WorkScreenPhase =
      LOADING_REASONS.has(source.reason)
        ? 'loading'
        : source.reason === 'offline'
          ? 'offline'
          : source.reason === 'revoked' || source.reason === 'auth-rejected'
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

  const hasCachedContent = workState.cached && workState.hosts.length > 0;
  if (workState.phase === 'revoked') {
    return Object.freeze({
      phase: 'revoked',
      cached: false,
      resyncing: false,
      errorCode: workState.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (workState.phase === 'offline') {
    return Object.freeze({
      phase: hasCachedContent ? 'ready' : 'offline',
      cached: hasCachedContent,
      resyncing: false,
      errorCode: workState.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (workState.phase === 'resyncing') {
    return Object.freeze({
      phase: workState.hosts.length > 0 ? 'ready' : 'loading',
      cached: hasCachedContent,
      resyncing: workState.hosts.length > 0,
      errorCode: workState.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (workState.phase === 'error') {
    const phase: WorkScreenPhase =
      workState.errorCode === 'permission_denied'
        ? 'permission-denied'
        : workState.errorCode === 'unsupported'
          ? 'unsupported'
          : workState.errorCode === 'incompatible'
            ? 'incompatible'
            : workState.errorCode === 'unknown_result'
              ? 'unknown'
              : 'error';
    return Object.freeze({
      phase,
      cached: hasCachedContent,
      resyncing: false,
      errorCode: workState.errorCode,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (workState.phase === 'empty') {
    return Object.freeze({
      phase: 'empty',
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  if (workState.phase === 'ready') {
    return Object.freeze({
      phase: workState.hosts.length > 0 ? 'ready' : 'empty',
      cached: false,
      resyncing: false,
      errorCode: null,
      sourceReason: null,
      sourceErrorCode: null,
    });
  }
  return Object.freeze({
    phase: 'loading',
    cached: hasCachedContent,
    resyncing: false,
    errorCode: null,
    sourceReason: null,
    sourceErrorCode: null,
  });
}
