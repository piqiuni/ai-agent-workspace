import type { MobileRouteDescriptor } from '../../security/contracts';
import type { SshRouteDescriptor } from '../../security/contracts';
import type { E2eeChannelBinding } from '../e2eeContracts';
import type { RelayDialer } from '../relay/relayTransport';
import type { ConnectionFailureCode } from '../../features/connect/types';
import {
  SshDirectClientError,
  type SshDirectChannel,
  type SshDirectDialer,
} from './contracts';

export interface SshE2eeRouteBinding {
  readonly kind: 'ssh';
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly hostKeyFingerprint: string;
  readonly mobileProtocolPort: number;
}

export type FullE2eeRouteBinding =
  | Extract<E2eeChannelBinding['route'], { readonly kind: 'relay' }>
  | SshE2eeRouteBinding;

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
): FullE2eeRouteBinding {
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

export function createSshE2eeRouteBinding(
  route: SshRouteDescriptor,
): Readonly<SshE2eeRouteBinding> {
  if (
    !route ||
    route.kind !== 'ssh' ||
    typeof route.host !== 'string' ||
    route.host.length < 1 ||
    route.host.length > 253 ||
    /[\u0000-\u0020\u007f]/.test(route.host) ||
    !Number.isSafeInteger(route.port) ||
    route.port < 1 ||
    route.port > 65_535 ||
    route.port === 8060 ||
    typeof route.username !== 'string' ||
    !/^[A-Za-z0-9._-]{1,64}$/.test(route.username) ||
    typeof route.hostKeyFingerprint !== 'string' ||
    !/^(?:SHA256:)?[A-Za-z0-9+/=_-]{32,128}$/.test(route.hostKeyFingerprint) ||
    !Number.isSafeInteger(route.mobileProtocolPort) ||
    route.mobileProtocolPort < 1024 ||
    route.mobileProtocolPort > 65_535 ||
    route.mobileProtocolPort === 8060 ||
    route.mobileProtocolPort === route.port
  ) {
    throw new SshDirectClientError('ssh_policy_invalid');
  }
  return Object.freeze({
    kind: 'ssh',
    host: route.host,
    port: route.port,
    username: route.username,
    hostKeyFingerprint: route.hostKeyFingerprint,
    mobileProtocolPort: route.mobileProtocolPort,
  });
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
