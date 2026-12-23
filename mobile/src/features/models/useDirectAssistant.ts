import { useEffect, useRef, useState } from 'react';
import type { GatewaySource } from '../connect';
import { createDirectAssistantClient } from './createDirectAssistantClient';
import { MobileModelController } from './modelController';
import {
  INITIAL_MOBILE_MODEL_STATE,
  type MobileModelState,
} from './types';

const UNAVAILABLE_DIRECT_ASSISTANT_STATE: MobileModelState = Object.freeze({
  ...INITIAL_MOBILE_MODEL_STATE,
  phase: 'offline',
  errorCode: 'gateway_not_ready',
});

export function useDirectAssistant(source: GatewaySource): {
  readonly state: MobileModelState;
  readonly controller: MobileModelController | null;
} {
  const [state, setState] = useState<MobileModelState>(
    source.mode === 'real-not-ready'
      ? UNAVAILABLE_DIRECT_ASSISTANT_STATE
      : INITIAL_MOBILE_MODEL_STATE,
  );
  const controllerRef = useRef<MobileModelController | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const client = createDirectAssistantClient(source);
    if (!client) {
      controllerRef.current = null;
      setState(UNAVAILABLE_DIRECT_ASSISTANT_STATE);
      setReady(true);
      return undefined;
    }
    const controller = new MobileModelController(client);
    controllerRef.current = controller;
    let active = true;
    setReady(false);
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.start().finally(() => {
      if (active) setReady(true);
    });
    return () => {
      active = false;
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [source]);

  return {
    state,
    controller: ready ? controllerRef.current : null,
  };
}
