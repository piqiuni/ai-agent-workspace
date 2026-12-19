import { useEffect, useRef, useState } from 'react';
import { createFixtureModelGateway } from './fixtureGateway';
import { MobileModelController } from './modelController';
import {
  INITIAL_MOBILE_MODEL_STATE,
  type MobileModelState,
} from './types';

export function useFixtureAssistant(): {
  readonly state: MobileModelState;
  readonly controller: MobileModelController | null;
} {
  const [state, setState] = useState<MobileModelState>(INITIAL_MOBILE_MODEL_STATE);
  const controllerRef = useRef<MobileModelController | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const controller = new MobileModelController(createFixtureModelGateway());
    controllerRef.current = controller;
    setReady(true);
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.start();
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, []);

  return {
    state,
    controller: ready ? controllerRef.current : null,
  };
}
