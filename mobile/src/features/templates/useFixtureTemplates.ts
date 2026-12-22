import { useEffect, useRef, useState } from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureTemplateGateway } from './fixtureGateway';
import { MobileTemplateController } from './templateController';
import {
  INITIAL_MOBILE_TEMPLATE_STATE,
  type MobileTemplateState,
} from './types';

export function useFixtureTemplates(scenarioId: ScenarioId): {
  readonly state: MobileTemplateState;
  readonly controller: MobileTemplateController | null;
  refresh: () => Promise<void>;
} {
  const [state, setState] = useState<MobileTemplateState>(INITIAL_MOBILE_TEMPLATE_STATE);
  const controllerRef = useRef<MobileTemplateController | null>(null);

  useEffect(() => {
    const controller = new MobileTemplateController(createFixtureTemplateGateway(scenarioId));
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load().then(() => {
      if (scenarioId === 'offline') controller.markOffline();
    });
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [scenarioId]);

  return {
    state,
    controller: controllerRef.current,
    refresh: () => controllerRef.current?.refresh() ?? Promise.resolve(),
  };
}
