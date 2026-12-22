import { useEffect, useRef, useState } from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureWorkGateway } from './fixtureGateway';
import { WorkController } from './workController';
import { INITIAL_WORK_STATE, type WorkState } from './types';

export function useFixtureWork(scenarioId: ScenarioId): {
  readonly state: WorkState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<WorkState>(INITIAL_WORK_STATE);
  const controllerRef = useRef<WorkController | null>(null);

  useEffect(() => {
    const controller = new WorkController(createFixtureWorkGateway(scenarioId));
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.start();
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [scenarioId]);

  return {
    state,
    reconnect: () => controllerRef.current?.reconnect() ?? Promise.resolve(),
    refresh: () => controllerRef.current?.refresh() ?? Promise.resolve(),
  };
}
