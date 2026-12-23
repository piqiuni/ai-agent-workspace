import { useMemo } from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureWorkGateway } from './fixtureGateway';
import { FIXTURE_GATEWAY_IDENTITY } from '../../demo/fixtureIdentity';
import { useWorkController } from './useWorkController';
import type { WorkState } from './types';

export function useFixtureWork(scenarioId: ScenarioId): {
  readonly state: WorkState;
  reconnect: () => Promise<void>;
  refresh: () => Promise<void>;
} {
  const client = useMemo(() => createFixtureWorkGateway(scenarioId), [scenarioId]);
  const controller = useWorkController(client, FIXTURE_GATEWAY_IDENTITY);

  return {
    state: controller.state,
    reconnect: controller.reconnect,
    refresh: controller.refresh,
  };
}
