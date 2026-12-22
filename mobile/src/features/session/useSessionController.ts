import { useCallback, useEffect, useRef, useState } from 'react';
import { gatewayIdentityKey, type GatewayIdentity } from '../work/gatewayIdentity';
import { SessionController } from './sessionController';
import { createInitialSessionState } from './sessionState';
import type {
  SessionStageGatewayClient,
  SessionStageState,
} from './types';

function stateKey(identity: GatewayIdentity | null, sessionId: string | null): string | null {
  if (!sessionId) return null;
  return `${gatewayIdentityKey(identity) ?? 'no-identity'}::${sessionId}`;
}

export function useSessionController(
  client: SessionStageGatewayClient | null,
  identity: GatewayIdentity | null,
  sessionId: string | null,
): {
  readonly state: SessionStageState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
  loadOlder: () => Promise<void>;
  disconnect: () => void;
  revoke: () => void;
} {
  const key = stateKey(identity, sessionId);
  const [state, setState] = useState<SessionStageState>(() =>
    createInitialSessionState(identity, sessionId),
  );
  const controllerRef = useRef<{ key: string | null; controller: SessionController } | null>(
    null,
  );

  useEffect(() => {
    controllerRef.current = null;
    if (!client || !sessionId) {
      setState(createInitialSessionState(identity, sessionId));
      return undefined;
    }
    const controller = new SessionController(client, sessionId, identity);
    controllerRef.current = { key, controller };
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.start();
    return () => {
      unsubscribe();
      if (controllerRef.current?.controller === controller) controllerRef.current = null;
      void controller.dispose();
    };
  }, [client, key]);

  const effectiveState =
    state.scopeKey === gatewayIdentityKey(identity) && state.sessionId === sessionId
      ? state
      : createInitialSessionState(identity, sessionId);
  const currentController = useCallback(
    () => (controllerRef.current?.key === key ? controllerRef.current.controller : null),
    [key],
  );
  const reconnect = useCallback(
    () => currentController()?.reconnect() ?? Promise.resolve(),
    [currentController],
  );
  const refresh = useCallback(
    () => currentController()?.refresh() ?? Promise.resolve(),
    [currentController],
  );
  const loadOlder = useCallback(
    () => currentController()?.loadOlder() ?? Promise.resolve(),
    [currentController],
  );
  const disconnect = useCallback(() => {
    currentController()?.disconnect();
  }, [currentController]);
  const revoke = useCallback(() => {
    currentController()?.revoke();
  }, [currentController]);

  return {
    state: effectiveState,
    reconnect,
    refresh,
    loadOlder,
    disconnect,
    revoke,
  };
}
