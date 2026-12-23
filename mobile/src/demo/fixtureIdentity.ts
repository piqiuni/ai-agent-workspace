import type { GatewayIdentity } from '../features/work/gatewayIdentity';

export const FIXTURE_GATEWAY_IDENTITY: GatewayIdentity = Object.freeze({
  mode: 'fixture',
  gatewayId: 'gw:v1:preview',
  connectionEpoch: 'fixture-connection-v1',
  capabilityDigest: 'fixture-capabilities-v1',
});
