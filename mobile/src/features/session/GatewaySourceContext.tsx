import {
  createContext,
  useContext,
  useMemo,
  type PropsWithChildren,
} from 'react';
import type { ScenarioId } from '../../domain/types';
import type {
  GatewaySource,
  NotReadyGatewaySource,
} from './gatewaySource';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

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

export function useFixtureGatewaySource(scenarioId: ScenarioId): GatewaySource {
  return useMemo(
    () =>
      demoRuntime.createGatewaySource(scenarioId) ?? {
        state: 'not-ready',
        reason: 'unsupported',
        errorCode: 'demo-disabled',
        previousIdentity: null,
      },
    [scenarioId],
  );
}

export function useMobileGatewaySource(): GatewaySource {
  return resolveMobileGatewaySource(useInjectedGatewaySource());
}
