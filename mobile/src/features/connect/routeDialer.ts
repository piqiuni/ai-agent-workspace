import type {
  MobileRouteDescriptor,
  SshRouteDescriptor,
} from '../../security/contracts';
import {
  relayCloseCodeToError,
  type RelayTransportErrorCode,
} from '../../transport/relay/relayTransport';

export interface SshRouteDialInput {
  readonly route: SshRouteDescriptor;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly grantRevision: number;
  readonly signal: AbortSignal;
}

export interface SshRouteCloseEvent {
  readonly code: number;
  readonly reason: string;
}

export interface GatewayRouteChannel {
  send(frame: Uint8Array): Promise<void>;
  onFrame(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: (event: SshRouteCloseEvent) => void): () => void;
  close(code?: number, reason?: string): Promise<void>;
  invalidateAuthorization?(): Promise<void>;
}

/**
 * Implemented by the #409 SSH runtime module. The connection controller owns
 * route selection, gateway/device verification, Noise, and protocol handshake;
 * this hook only supplies the fixed-forward byte/frame channel for an SSH
 * route carrying its dedicated mobileProtocolPort.
 */
export interface SshRouteDialer {
  dial(input: SshRouteDialInput): Promise<GatewayRouteChannel>;
}

export function selectGatewayRoute(
  routes: readonly MobileRouteDescriptor[],
  sshRoute?: SshRouteDialer,
): MobileRouteDescriptor | null {
  const relay = routes.find((route) => route.kind === 'relay');
  if (relay) return relay;
  if (sshRoute === undefined) return null;
  return routes.find((route) => route.kind === 'ssh') ?? null;
}

export function classifyRouteCloseEvent(event: SshRouteCloseEvent): {
  readonly errorCode: RelayTransportErrorCode;
  readonly cleanupReason: 'authorization_revoked' | 'route_closed';
} {
  const reason = event.reason.toLowerCase();
  if (
    event.code === 4012 ||
    reason.includes('revoked') ||
    reason.includes('access_revoked')
  ) {
    return { errorCode: 'access_revoked', cleanupReason: 'authorization_revoked' };
  }
  return {
    errorCode: relayCloseCodeToError(event.code) ?? 'transport_offline',
    cleanupReason: 'route_closed',
  };
}
