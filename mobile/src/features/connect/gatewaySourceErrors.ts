import { NativeSecurityError } from '../../security/contracts';
import { ProtocolAdapterError } from '../../transport/e2eeContracts';
import { RelayTransportError } from '../../transport/relay/relayTransport';
import type { ConnectionFailure, ConnectionFailureCode } from './types';

export type GatewaySourceErrorCode =
  | 'transport-unavailable'
  | 'offline'
  | 'auth-rejected'
  | 'revoked'
  | 'incompatible'
  | 'unsupported-capability'
  | 'unsupported-method'
  | 'permission-denied'
  | 'not-ready'
  | 'invalid-params'
  | 'not-found'
  | 'conflict'
  | 'rate-limited'
  | 'busy'
  | 'deadline-exceeded'
  | 'slow-consumer'
  | 'resync-required'
  | 'cursor-expired'
  | 'operation-outcome-unknown'
  | 'internal'
  | 'unknown';

export interface GatewaySourceErrorDetails {
  readonly code: GatewaySourceErrorCode;
  readonly safeToRetrySameOperation?: boolean;
  readonly retryAfterMs?: number;
  readonly operationId?: string;
  readonly protocolCode?: string;
  readonly messageKey?: string;
}

export class GatewaySourceError extends Error {
  readonly code: GatewaySourceErrorCode;
  readonly safeToRetrySameOperation: boolean;
  readonly retryAfterMs?: number;
  readonly operationId?: string;
  readonly protocolCode?: string;
  readonly messageKey?: string;

  constructor(details: GatewaySourceErrorDetails) {
    super(details.code);
    this.name = 'GatewaySourceError';
    this.code = details.code;
    this.safeToRetrySameOperation = details.safeToRetrySameOperation ?? false;
    this.retryAfterMs = details.retryAfterMs;
    this.operationId = details.operationId;
    this.protocolCode = details.protocolCode;
    this.messageKey = details.messageKey;
  }
}

const PROTOCOL_ERROR_MAP: Readonly<Record<string, GatewaySourceErrorCode>> = {
  authorization_revoked: 'revoked',
  forbidden: 'permission-denied',
  unauthenticated: 'auth-rejected',
  unauthorized: 'auth-rejected',
  unsupported_capability: 'unsupported-capability',
  invalid_params: 'invalid-params',
  not_found: 'not-found',
  conflict: 'conflict',
  rate_limited: 'rate-limited',
  busy: 'busy',
  deadline_exceeded: 'deadline-exceeded',
  slow_consumer: 'slow-consumer',
  resync_required: 'resync-required',
  cursor_expired: 'cursor-expired',
  operation_outcome_unknown: 'operation-outcome-unknown',
  transport_unavailable: 'transport-unavailable',
  internal_error: 'internal',
};

export function normalizeGatewaySourceError(error: unknown): GatewaySourceError {
  if (error instanceof GatewaySourceError) return error;
  if (error instanceof ProtocolAdapterError) {
    const protocolCode = error.protocolCode;
    const mapped = protocolCode ? PROTOCOL_ERROR_MAP[protocolCode] : undefined;
    const code: GatewaySourceErrorCode =
      mapped ??
      (error.code === 'protocol_incompatible'
        ? 'incompatible'
        : error.code === 'authorization_revoked'
          ? 'revoked'
          : error.code === 'protocol_auth_rejected'
            ? 'auth-rejected'
            : error.code === 'protocol_connection_lost'
              ? 'transport-unavailable'
              : 'unknown');
    return new GatewaySourceError({
      code,
      safeToRetrySameOperation:
        error.safeToRetrySameOperation ?? code === 'transport-unavailable',
      retryAfterMs: error.retryAfterMs,
      operationId: error.operationId,
      protocolCode,
      messageKey: error.messageKey,
    });
  }
  if (error instanceof RelayTransportError) {
    const code: GatewaySourceErrorCode =
      error.code === 'access_revoked'
        ? 'revoked'
        : error.code === 'join_rejected'
          ? 'auth-rejected'
          : error.code === 'counterpart_offline' || error.code === 'join_timeout'
            ? 'offline'
            : error.code === 'role_occupied'
              ? 'conflict'
              : error.code === 'slow_consumer'
                ? 'slow-consumer'
                : error.code === 'capacity_exceeded'
                  ? 'rate-limited'
                  : error.code === 'protocol_error'
                    ? 'internal'
                    : 'transport-unavailable';
    return new GatewaySourceError({
      code,
      safeToRetrySameOperation:
        ['offline', 'transport-unavailable', 'slow-consumer', 'rate-limited'].includes(code),
    });
  }
  if (error instanceof NativeSecurityError) {
    return new GatewaySourceError({
      code:
        error.code === 'gateway_verification_failed'
          ? 'auth-rejected'
          : 'transport-unavailable',
      safeToRetrySameOperation: false,
    });
  }
  if (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    (error as { code: string }).code.startsWith('ssh_')
  ) {
    const sshCode = (error as { code: string }).code;
    return new GatewaySourceError({
      code:
        sshCode === 'ssh_authorization_revoked' || sshCode === 'ssh_session_revoked'
          ? 'revoked'
          : sshCode === 'ssh_authorization_rejected'
            ? 'auth-rejected'
            : sshCode === 'ssh_native_connect_failed' ||
                sshCode === 'ssh_tunnel_close_failed'
              ? 'transport-unavailable'
              : 'incompatible',
      safeToRetrySameOperation: sshCode === 'ssh_native_connect_failed',
      protocolCode: sshCode,
    });
  }
  return new GatewaySourceError({ code: 'unknown', safeToRetrySameOperation: false });
}

export function normalizeConnectionFailure(
  failure: ConnectionFailure,
): GatewaySourceError {
  const code: GatewaySourceErrorCode =
    failure.code === 'device_revoked' || failure.code === 'authorization_revoked'
      ? 'revoked'
      : failure.code === 'protocol_auth_rejected' ||
          failure.code === 'gateway_fingerprint_mismatch' ||
          failure.code === 'e2ee_identity_mismatch' ||
          failure.code === 'identity_unavailable' ||
          failure.code === 'relay_join_rejected'
        ? 'auth-rejected'
        : failure.code === 'protocol_incompatible' ||
            failure.code === 'invalid_dependency'
          ? 'incompatible'
          : failure.code === 'transport_offline' ||
              failure.code === 'route_unavailable' ||
              failure.code === 'relay_counterpart_offline' ||
              failure.code === 'relay_route_not_found' ||
              failure.code === 'relay_heartbeat_timeout'
            ? 'offline'
            : failure.code === 'relay_slow_consumer'
              ? 'slow-consumer'
              : failure.code === 'relay_capacity_exceeded'
                ? 'rate-limited'
                : failure.code === 'relay_role_occupied'
                  ? 'conflict'
                  : failure.code === 'relay_control_unavailable'
                    ? 'transport-unavailable'
                    : failure.code === 'relay_protocol_error'
                      ? 'internal'
                      : 'unknown';
  return new GatewaySourceError({
    code,
    safeToRetrySameOperation: failure.retryable,
    protocolCode: failure.code,
  });
}
