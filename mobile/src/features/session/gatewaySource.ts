import type { GatewayIdentity } from '../work/gatewayIdentity';
import type { WorkGatewayClient } from '../work/types';
import type { SessionStageGatewayClient } from './types';

export type GatewaySourceNotReadyReason =
  | 'initializing'
  | 'connecting'
  | 'authenticating'
  | 'reconnecting'
  | 'pairing-pending'
  | 'suspended'
  | 'offline'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'unsupported'
  | 'permission-denied'
  | 'no-provider'
  | 'no-gateway'
  | 'unknown';

export type GatewaySourceInvalidationReason =
  | 'disconnected'
  | 'revoked'
  | 'switched'
  | 'replaced'
  | 'offline'
  | 'auth-rejected'
  | 'incompatible';

export interface GatewaySourceInvalidation {
  readonly reason: GatewaySourceInvalidationReason;
  readonly previousIdentity: GatewayIdentity | null;
}

export interface ReadyGatewaySource {
  readonly state: 'ready';
  readonly identity: GatewayIdentity;
  readonly work: WorkGatewayClient;
  readonly session: SessionStageGatewayClient;
  readonly fixtureControls: boolean;
  subscribeInvalidation?(
    listener: (event: GatewaySourceInvalidation) => void,
  ): () => void;
}

export interface NotReadyGatewaySource {
  readonly state: 'not-ready';
  readonly reason: GatewaySourceNotReadyReason;
  readonly errorCode: string;
  readonly previousIdentity: GatewayIdentity | null;
}

export type GatewaySource = ReadyGatewaySource | NotReadyGatewaySource;
