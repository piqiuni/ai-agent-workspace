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
  block: (reason: string) => void;
} {
  const scopeKey = gatewayIdentityKey(identity);
  const [state, setState] = useState<WorkState>(() => initialState(identity));
  const controllerRef = useRef<{
    scopeKey: string | null;
    client: WorkGatewayClient;
    controller: WorkController;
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
    const controller = new WorkController(client, identity);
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
  const block = useCallback(
    (reason: string) => {
      if (controllerRef.current?.scopeKey === scopeKey) {
        controllerRef.current.controller.block(reason);
      }
    },
    [scopeKey],
  );

  return {
    state: effectiveState,
    reconnect,
    refresh,
    disconnect,
    revoke,
    block,
  };
}
