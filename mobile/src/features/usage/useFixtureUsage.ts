import { useEffect, useRef, useState } from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureUsageGateway } from './fixtureGateway';
import { MobileUsageController } from './usageController';
import {
  INITIAL_MOBILE_USAGE_STATE,
  type MobileUsageRange,
  type MobileUsageState,
} from './types';

export function useFixtureUsage(
  scenarioId: ScenarioId,
  initialRange: MobileUsageRange = '7d',
  enabled = true,
): {
  readonly state: MobileUsageState;
  readonly controller: MobileUsageController | null;
  reload: (range?: MobileUsageRange) => Promise<void>;
} {
  const [state, setState] = useState<MobileUsageState>({
    ...INITIAL_MOBILE_USAGE_STATE,
    range: initialRange,
  });
  const controllerRef = useRef<MobileUsageController | null>(null);

  useEffect(() => {
    if (!enabled) {
      controllerRef.current = null;
      setState({ ...INITIAL_MOBILE_USAGE_STATE, range: initialRange });
      return undefined;
    }
    const controller = new MobileUsageController(createFixtureUsageGateway(scenarioId));
    controllerRef.current = controller;
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.load(initialRange).then(() => {
      if (scenarioId === 'offline') controller.markOffline();
    });
    return () => {
      unsubscribe();
      controllerRef.current = null;
      void controller.dispose();
    };
  }, [enabled, initialRange, scenarioId]);

  return {
    state,
    controller: controllerRef.current,
    reload: (range) => controllerRef.current?.load(range) ?? Promise.resolve(),
  };
}
