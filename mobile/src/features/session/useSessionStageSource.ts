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
  const work = useWorkController(ready?.work ?? null, ready?.identity ?? null);
  const session = useMemo(
    () => (sessionId ? findSession(work.state.hosts, sessionId) : null),
    [sessionId, work.state.hosts],
  );
  const stage = useSessionController(
    ready?.session ?? null,
    ready?.identity ?? null,
    session ? sessionId : null,
  );

  useEffect(() => {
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
  }, [ready, stage.disconnect, stage.revoke, work.disconnect, work.revoke]);

  const reconnect = useCallback(async () => {
    await Promise.all([work.reconnect(), stage.reconnect()]);
  }, [stage.reconnect, work.reconnect]);
  const refresh = useCallback(async () => {
    await Promise.all([work.refresh(), stage.refresh()]);
  }, [stage.refresh, work.refresh]);

  return {
    workState: work.state,
    session,
    stageState:
      ready && sessionId
        ? stage.state
        : createInitialSessionState(ready?.identity ?? null, sessionId),
    reconnect,
    refresh,
    loadOlder: stage.loadOlder,
  };
}
