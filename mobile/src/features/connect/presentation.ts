import type { AppCopy } from '../../i18n/copy';
import type { PairingFlowErrorCode } from './pairingCoordinator';
import type {
  ConnectionFailureCode,
  ConnectionPhase,
  ConnectionStage,
  ProtocolCapabilityView,
} from './types';

type ConnectCopyKey = keyof AppCopy['connect'];

export const connectionPhaseCopyKey: Readonly<Record<ConnectionPhase, ConnectCopyKey>> = {
  'no-gateway': 'statusNoGateway',
  unpaired: 'statusUnpaired',
  connecting: 'statusConnecting',
  authenticating: 'statusAuthenticating',
  ready: 'statusReady',
  reconnecting: 'statusReconnecting',
  offline: 'statusOffline',
  'auth-rejected': 'statusAuthRejected',
  revoked: 'statusRevoked',
  incompatible: 'statusIncompatible',
  suspended: 'statusSuspended',
};

export const connectionPhaseTone: Readonly<
  Record<ConnectionPhase, 'neutral' | 'accent' | 'success' | 'warning' | 'danger'>
> = {
  'no-gateway': 'neutral',
  unpaired: 'neutral',
  connecting: 'accent',
  authenticating: 'accent',
  ready: 'success',
  reconnecting: 'warning',
  offline: 'warning',
  'auth-rejected': 'danger',
  revoked: 'danger',
  incompatible: 'danger',
  suspended: 'neutral',
};

export const connectionStageLabels: Readonly<Record<ConnectionStage, string>> = {
  idle: 'idle',
  'checking-identity': 'identity',
  'dialing-relay': 'relay',
  'e2ee-handshake': 'e2ee',
  'protocol-handshake': 'protocol',
  ready: 'ready',
  'reconnect-wait': 'retry-wait',
  closed: 'closed',
};

export function failureCopyKey(code: ConnectionFailureCode): ConnectCopyKey {
  switch (code) {
    case 'native_security_unavailable':
    case 'identity_unavailable':
      return 'errorNative';
    case 'gateway_fingerprint_mismatch':
    case 'e2ee_identity_mismatch':
      return 'errorFingerprint';
    case 'relay_join_rejected':
    case 'relay_role_occupied':
    case 'relay_protocol_error':
      return 'errorRelayRejected';
    case 'relay_route_not_found':
    case 'relay_counterpart_offline':
    case 'relay_slow_consumer':
    case 'relay_heartbeat_timeout':
    case 'relay_capacity_exceeded':
    case 'relay_control_unavailable':
    case 'route_unavailable':
    case 'transport_offline':
    case 'ssh_tunnel_close_failed':
      return 'errorRelayUnavailable';
    case 'e2ee_handshake_failed':
      return 'errorE2ee';
    case 'protocol_incompatible':
    case 'invalid_dependency':
      return 'errorIncompatible';
    case 'protocol_auth_rejected':
      return 'errorFingerprint';
    case 'device_revoked':
    case 'authorization_revoked':
      return 'statusRevoked';
    case 'write_outcome_unknown':
      return 'errorWriteOutcomeUnknown';
    case 'recovery_unavailable':
      return 'errorRecoveryUnavailable';
    case 'unknown':
      return 'errorUnknown';
  }
}

export function pairingErrorCopyKey(code: PairingFlowErrorCode): ConnectCopyKey {
  switch (code) {
    case 'duplicate_key':
      return 'errorDuplicateKey';
    case 'legacy_ssh_route_upgrade_required':
      return 'errorLegacyRouteUpgrade';
    case 'mobile_protocol_port_conflict':
      return 'errorMobilePortConflict';
    case 'bootstrap_expired':
    case 'pairing_expired':
    case 'pairing_denied':
    case 'pairing_revoked':
      return 'errorExpired';
    case 'gateway_fingerprint_mismatch':
      return 'errorFingerprint';
    case 'native_security_unavailable':
    case 'identity_unavailable':
      return 'errorNative';
    case 'ssh_key_provisioning_required':
    case 'ssh_key_provisioning_failed':
      return 'errorSshKeyProvisioning';
    case 'enrollment_transport_unavailable':
      return 'errorEnrollmentTransport';
    case 'enrollment_transport_failed':
      return 'errorEnrollmentTransportFailed';
    case 'relay_route_unavailable':
    case 'relay_credential_unavailable':
      return 'errorRelayUnavailable';
    case 'pairing_request_rejected':
      return 'errorRelayRejected';
    default:
      return 'errorInvalidPayload';
  }
}

export function supportedCapabilityIds(
  capabilities: readonly ProtocolCapabilityView[],
): readonly string[] {
  return capabilities
    .filter((capability) => capability.support === 'supported')
    .map((capability) => capability.id);
}
