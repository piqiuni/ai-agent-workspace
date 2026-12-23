import { useCallback, useEffect, useMemo } from 'react';
import type { SessionSummary } from '../../domain/types';
import { findSession } from '../../domain/viewModels';
import { useWorkController } from '../work/useWorkController';
import {
  createInitialSessionState,
} from './sessionState';
import type { GatewaySource } from './gatewaySource';
import { useSessionController } from './useSessionController';
import type { SessionStageState } from './types';
import { blockingSessionErrorCode } from '../../shared/sourceTerminal';

export function useSessionStageSource(
  source: GatewaySource,
  sessionId: string | null,
): {
  readonly workState: ReturnType<typeof useWorkController>['state'];
  readonly session: SessionSummary | null;
  readonly stageState: SessionStageState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
  loadOlder: () => Promise<void>;
} {
  const ready = source.state === 'ready' ? source : null;
  const identity =
    source.state === 'ready' ? source.identity : source.previousIdentity ?? null;
  const work = useWorkController(ready?.work ?? null, identity);
  const session = useMemo(
    () => (sessionId ? findSession(work.state.hosts, sessionId) : null),
    [sessionId, work.state.hosts],
  );
  const stage = useSessionController(
    ready?.session ?? null,
    identity,
    session ? sessionId : null,
  );

  useEffect(() => {
    if (source.state === 'not-ready') {
      if (source.reason === 'revoked' || source.reason === 'auth-rejected') {
        work.revoke();
        stage.revoke();
      } else if (blockingSessionErrorCode(source.reason)) {
        work.block(source.reason);
        stage.block(source.reason);
      } else {
        work.disconnect();
        stage.disconnect();
      }
      return undefined;
    }
    if (!ready?.subscribeInvalidation) return undefined;
    return ready.subscribeInvalidation((event) => {
      if (event.reason === 'revoked' || event.reason === 'auth-rejected') {
        work.revoke();
        stage.revoke();
      } else {
        work.disconnect();
        stage.disconnect();
      }
    });
  }, [
    ready,
    source,
    stage.block,
    stage.disconnect,
    stage.revoke,
    work.block,
    work.disconnect,
    work.revoke,
  ]);

  const reconnect = useCallback(async () => {
    if (!ready) return;
    await Promise.all([work.reconnect(), stage.reconnect()]);
  }, [ready, stage.reconnect, work.reconnect]);
  const refresh = useCallback(async () => {
    if (!ready) return;
    await Promise.all([work.refresh(), stage.refresh()]);
  }, [ready, stage.refresh, work.refresh]);

  return {
    workState: work.state,
    session,
    stageState:
      sessionId && identity
        ? stage.state
        : createInitialSessionState(identity, sessionId),
    reconnect,
    refresh,
    loadOlder: stage.loadOlder,
  };
}
