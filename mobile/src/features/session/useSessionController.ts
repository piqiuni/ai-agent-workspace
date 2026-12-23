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
  block: (reason: string) => void;
} {
  const key = stateKey(identity, sessionId);
  const [state, setState] = useState<SessionStageState>(() =>
    createInitialSessionState(identity, sessionId),
  );
  const controllerRef = useRef<{
    key: string | null;
    client: SessionStageGatewayClient;
    controller: SessionController;
    unsubscribe: () => void;
  } | null>(null);

  useEffect(() => {
    const current = controllerRef.current;
    if (client && sessionId && current?.client === client && current.key === key) {
      return;
    }
    if (!client || !sessionId) {
      if (current && current.key === key && sessionId) {
        current.controller.disconnect();
        return;
      }
      if (current) {
        current.unsubscribe();
        void current.controller.dispose();
        controllerRef.current = null;
      }
      setState(createInitialSessionState(identity, sessionId));
      return;
    }
    if (current) {
      current.unsubscribe();
      void current.controller.dispose();
    }
    const controller = new SessionController(client, sessionId, identity);
    const unsubscribe = controller.subscribe(setState);
    controllerRef.current = { key, client, controller, unsubscribe };
    setState(controller.getState());
    void controller.start();
  }, [client, key]);

  useEffect(
    () => () => {
      const current = controllerRef.current;
      controllerRef.current = null;
      if (current) {
        current.unsubscribe();
        void current.controller.dispose();
      }
    },
    [],
  );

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
  const block = useCallback(
    (reason: string) => {
      currentController()?.block(reason);
    },
    [currentController],
  );

  return {
    state: effectiveState,
    reconnect,
    refresh,
    loadOlder,
    disconnect,
    revoke,
    block,
  };
}
