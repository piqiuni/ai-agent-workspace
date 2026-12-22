import { useEffect, useRef, useState } from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureRunsGateway } from './fixtureGateway';
import { RunsController } from './runsController';
import { INITIAL_RUNS_STATE, type RunsState } from './types';

export function useFixtureRuns(scenarioId: ScenarioId): {
  readonly state: RunsState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<RunsState>(INITIAL_RUNS_STATE);
  const controllerRef = useRef<RunsController | null>(null);

  useEffect(() => {
    const controller = new RunsController(createFixtureRunsGateway(scenarioId));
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
