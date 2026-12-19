import type { NativeSecurityAdapter } from '../../security/contracts';
import { createUnavailableNativeSecurityAdapter } from '../../security/unavailableNativeSecurity';
import {
  createUnavailableE2eeFactory,
  createUnavailableProtocolClientFactory,
  type MobileE2eeFactory,
  type MobileProtocolClientFactory,
} from '../../transport/e2eeContracts';
import {
  createRelayDialer,
  type RelayDialer,
} from '../../transport/relay/relayTransport';
import { createWebSocketRelaySocketFactory } from '../../transport/relay/webSocketRelaySocketFactory';
import {
  InMemoryConnectionMetadataStore,
  type ConnectionMetadataStore,
} from './connectionStore';

export interface MobileConnectionRuntime {
  readonly security: NativeSecurityAdapter;
  readonly relay: RelayDialer;
  readonly e2ee: MobileE2eeFactory;
  readonly protocol: MobileProtocolClientFactory;
  readonly store: ConnectionMetadataStore;
}

/**
 * Safe default for the current JS shell. Relay framing and WebSocket dialing
 * are implemented, while key ownership, Noise handshake and protocol client
 * stay behind explicit adapters until the native modules are installed.
 */
export function createDefaultMobileConnectionRuntime(): MobileConnectionRuntime {
  return {
    security: createUnavailableNativeSecurityAdapter(),
    relay: createRelayDialer(createWebSocketRelaySocketFactory()),
    e2ee: createUnavailableE2eeFactory(),
    protocol: createUnavailableProtocolClientFactory(),
    store: new InMemoryConnectionMetadataStore(),
  };
}
