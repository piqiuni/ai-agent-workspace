import {
  createContext,
  useContext,
  useMemo,
  type PropsWithChildren,
} from 'react';
import type { ScenarioId } from '../../domain/types';
import { createFixtureWorkGateway } from '../work/fixtureGateway';
import { FIXTURE_GATEWAY_IDENTITY } from '../work/gatewayIdentity';
import { createFixtureSessionGateway } from './fixtureGateway';
import type {
  GatewaySource,
  NotReadyGatewaySource,
  ReadyGatewaySource,
} from './gatewaySource';

const GatewaySourceContext = createContext<GatewaySource | null>(null);

export const NO_PROVIDER_GATEWAY_SOURCE: NotReadyGatewaySource = Object.freeze({
  state: 'not-ready',
  reason: 'no-provider',
  errorCode: 'provider-missing',
  previousIdentity: null,
});

export function resolveMobileGatewaySource(
  injected: GatewaySource | null,
): GatewaySource {
  return injected ?? NO_PROVIDER_GATEWAY_SOURCE;
}

export function SessionGatewaySourceProvider({
  source,
  children,
}: PropsWithChildren<{ readonly source: GatewaySource }>) {
  return (
    <GatewaySourceContext.Provider value={source}>
      {children}
    </GatewaySourceContext.Provider>
  );
}

export function useInjectedGatewaySource(): GatewaySource | null {
  return useContext(GatewaySourceContext);
}

export function useFixtureGatewaySource(scenarioId: ScenarioId): ReadyGatewaySource {
  return useMemo(
    () => ({
      state: 'ready',
      identity: FIXTURE_GATEWAY_IDENTITY,
      work: createFixtureWorkGateway(scenarioId),
      session: createFixtureSessionGateway(scenarioId),
      fixtureControls: true,
    }),
    [scenarioId],
  );
}

export function useMobileGatewaySource(): GatewaySource {
  return resolveMobileGatewaySource(useInjectedGatewaySource());
}
