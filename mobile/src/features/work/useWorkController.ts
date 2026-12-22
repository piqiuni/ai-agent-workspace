import { useCallback, useEffect, useRef, useState } from 'react';
import {
  gatewayIdentityKey,
  type GatewayIdentity,
} from './gatewayIdentity';
import { WorkController } from './workController';
import {
  INITIAL_WORK_STATE,
  type WorkGatewayClient,
  type WorkState,
} from './types';

function initialState(identity: GatewayIdentity | null): WorkState {
  return Object.freeze({
    ...INITIAL_WORK_STATE,
    identity,
    scopeKey: gatewayIdentityKey(identity),
  });
}

export function useWorkController(
  client: WorkGatewayClient | null,
  identity: GatewayIdentity | null,
): {
  readonly state: WorkState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
  disconnect: () => void;
  revoke: () => void;
} {
  const scopeKey = gatewayIdentityKey(identity);
  const [state, setState] = useState<WorkState>(() => initialState(identity));
  const controllerRef = useRef<{ scopeKey: string | null; controller: WorkController } | null>(null);

  useEffect(() => {
    controllerRef.current = null;
    if (!client) {
      setState(initialState(identity));
      return undefined;
    }
    const controller = new WorkController(client, identity);
    controllerRef.current = { scopeKey, controller };
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.start();
    return () => {
      unsubscribe();
      if (controllerRef.current?.controller === controller) controllerRef.current = null;
      void controller.dispose();
    };
  }, [client, scopeKey]);

  const effectiveState = state.scopeKey === scopeKey ? state : initialState(identity);
  const reconnect = useCallback(
    () => {
      const current =
        controllerRef.current?.scopeKey === scopeKey ? controllerRef.current.controller : null;
      return current?.reconnect() ?? Promise.resolve();
    },
    [scopeKey],
  );
  const refresh = useCallback(
    () => {
      const current =
        controllerRef.current?.scopeKey === scopeKey ? controllerRef.current.controller : null;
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
