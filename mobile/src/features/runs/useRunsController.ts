import { useCallback, useEffect, useRef, useState } from 'react';
import {
  gatewayIdentityKey,
  type GatewayIdentity,
} from '../work/gatewayIdentity';
import { RunsController } from './runsController';
import {
  INITIAL_RUNS_STATE,
  type RunsGatewayClient,
  type RunsState,
} from './types';

function initialState(identity: GatewayIdentity | null): RunsState {
  return Object.freeze({
    ...INITIAL_RUNS_STATE,
    identity,
    scopeKey: gatewayIdentityKey(identity),
  });
}

export function useRunsController(
  client: RunsGatewayClient | null,
  identity: GatewayIdentity | null,
): {
  readonly state: RunsState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
  disconnect: () => void;
  revoke: () => void;
} {
  const scopeKey = gatewayIdentityKey(identity);
  const [state, setState] = useState<RunsState>(() => initialState(identity));
  const controllerRef = useRef<{
    scopeKey: string | null;
    client: RunsGatewayClient;
    controller: RunsController;
    unsubscribe: () => void;
  } | null>(null);

  useEffect(() => {
    const current = controllerRef.current;
    if (client && current?.client === client && current.scopeKey === scopeKey) {
      return;
    }
    if (!client) {
      if (current && current.scopeKey === scopeKey) {
        current.controller.disconnect();
        return;
      }
      if (current) {
        current.unsubscribe();
        void current.controller.dispose();
        controllerRef.current = null;
      }
      setState(initialState(identity));
      return;
    }
    if (current) {
      current.unsubscribe();
      void current.controller.dispose();
    }
    const controller = new RunsController(client, identity);
    const unsubscribe = controller.subscribe(setState);
    controllerRef.current = { scopeKey, client, controller, unsubscribe };
    setState(controller.getState());
    void controller.start();
  }, [client, scopeKey]);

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

  const effectiveState = state.scopeKey === scopeKey ? state : initialState(identity);
  const reconnect = useCallback(
    () => {
      const current =
        controllerRef.current?.scopeKey === scopeKey
          ? controllerRef.current.controller
          : null;
      return current?.reconnect() ?? Promise.resolve();
    },
    [scopeKey],
  );
  const refresh = useCallback(
    () => {
      const current =
        controllerRef.current?.scopeKey === scopeKey
          ? controllerRef.current.controller
          : null;
      return current?.refresh() ?? Promise.resolve();
    },
    [scopeKey],
  );
  const disconnect = useCallback(() => {
    if (controllerRef.current?.scopeKey === scopeKey) {
      controllerRef.current.controller.disconnect();
    }
  }, [scopeKey]);
  const revoke = useCallback(() => {
    if (controllerRef.current?.scopeKey === scopeKey) {
      controllerRef.current.controller.revoke();
    }
  }, [scopeKey]);

  return {
    state: effectiveState,
    reconnect,
    refresh,
    disconnect,
    revoke,
  };
}
