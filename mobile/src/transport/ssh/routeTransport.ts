import type { MobileRouteDescriptor } from '../../security/contracts';
import type { E2eeChannelBinding } from '../e2eeContracts';
import type { RelayDialer } from '../relay/relayTransport';
import type { ConnectionFailureCode } from '../../features/connect/types';
import {
  SshDirectClientError,
  type SshDirectChannel,
  type SshDirectDialer,
} from './contracts';

export type ConnectionChannel = Pick<
  SshDirectChannel,
  'send' | 'onFrame' | 'onClose' | 'close'
>;

export interface RouteDialInput {
  readonly route: MobileRouteDescriptor;
  readonly deviceId: string;
  readonly grantRevision: number;
  readonly signal: AbortSignal;
  readonly relay: RelayDialer;
  readonly ssh?: SshDirectDialer;
}

export function startRouteDial(input: RouteDialInput): Promise<ConnectionChannel> {
  if (input.route.kind === 'relay') {
    return input.relay.dial({
      origin: input.route.origin,
      routeId: input.route.routeId,
      deviceId: input.deviceId,
      signal: input.signal,
    });
  }
  if (!input.ssh) {
    return Promise.reject(new SshDirectClientError('ssh_transport_unavailable'));
  }
  return input.ssh.dial({
    route: input.route,
    deviceId: input.deviceId,
    grantRevision: input.grantRevision,
    pairing: false,
    signal: input.signal,
  });
}

export function e2eeRouteBindingFor(
  route: MobileRouteDescriptor,
): E2eeChannelBinding['route'] {
  if (route.kind === 'relay') return { kind: 'relay', routeId: route.routeId };
  const binding = {
    kind: 'ssh' as const,
    host: route.host,
    port: route.port,
    username: route.username,
    hostKeyFingerprint: route.hostKeyFingerprint,
    mobileProtocolPort: route.mobileProtocolPort,
  };
  return binding;
}

export function sshConnectionFailureCode(error: unknown): ConnectionFailureCode | null {
  if (!(error instanceof SshDirectClientError)) return null;
  switch (error.code) {
    case 'ssh_host_key_mismatch':
      return 'gateway_fingerprint_mismatch';
    case 'ssh_credential_rejected':
    case 'ssh_credential_unavailable':
    case 'ssh_credential_handle_invalid':
    case 'ssh_authorization_context_invalid':
      return 'native_security_unavailable';
    case 'ssh_authorization_revoked':
    case 'ssh_session_revoked':
      return 'device_revoked';
    case 'ssh_authorization_rejected':
      return 'protocol_auth_rejected';
    case 'ssh_tunnel_close_failed':
      return 'transport_offline';
    case 'ssh_policy_invalid':
    case 'ssh_forward_rejected':
    case 'ssh_transport_unavailable':
    case 'ssh_native_connect_failed':
    case 'ssh_tunnel_url_invalid':
      return 'route_unavailable';
    case 'ssh_session_already_active':
      return 'unknown';
  }
}
