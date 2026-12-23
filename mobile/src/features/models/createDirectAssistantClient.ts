import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../connect';
import { createGatewayModelClient } from './gatewayModelClient';
import type { MobileModelGatewayClient } from './types';
import { demoRuntime } from '@sovrel-mobile-demo/runtime';

export interface DirectAssistantClientFactories {
  readonly createReal?: (source: GatewaySourceRealReady) => MobileModelGatewayClient;
  readonly createDemo?: () => MobileModelGatewayClient | null;
}

export function createDirectAssistantClient(
  source: GatewaySource,
  factories: DirectAssistantClientFactories = {},
): MobileModelGatewayClient | null {
  if (source.mode === 'real-ready') {
    return (factories.createReal ?? createGatewayModelClient)(source);
  }
  if (source.mode === 'demo') {
    return (factories.createDemo ?? (() => demoRuntime.createDirectAssistantClient()))();
  }
  return null;
}
