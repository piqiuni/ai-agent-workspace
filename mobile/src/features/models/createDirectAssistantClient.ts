import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../connect';
import { createFixtureModelGateway } from './fixtureGateway';
import { createGatewayModelClient } from './gatewayModelClient';
import type { MobileModelGatewayClient } from './types';

export interface DirectAssistantClientFactories {
  readonly createReal?: (source: GatewaySourceRealReady) => MobileModelGatewayClient;
  readonly createDemo?: () => MobileModelGatewayClient;
}

export function createDirectAssistantClient(
  source: GatewaySource,
  factories: DirectAssistantClientFactories = {},
): MobileModelGatewayClient | null {
  if (source.mode === 'real-ready') {
    return (factories.createReal ?? createGatewayModelClient)(source);
  }
  if (source.mode === 'demo') {
    return (factories.createDemo ?? createFixtureModelGateway)();
  }
  return null;
}
