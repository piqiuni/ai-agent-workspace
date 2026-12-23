export const P2P_TRANSPORT_ERROR_CODES = [
  'expo_go_unavailable',
  'native_module_missing',
  'native_module_incompatible',
  'webrtc_runtime_unavailable',
  'crypto_unavailable',
  'noise_auth_unavailable',
  'network_observer_unavailable',
  'invalid_configuration',
  'ticket_expired',
  'stun_not_configured',
  'public_stun_forbidden',
  'turn_forbidden',
  'local_network_permission_denied',
  'network_unavailable',
  'permission_denied',
  'candidate_gathering_failed',
  'invalid_signaling',
  'ice_failed',
  'ice_timeout',
  'datachannel_failed',
  'datachannel_closed',
  'noise_handshake_timeout',
  'noise_handshake_failed',
  'noise_record_invalid',
  'noise_not_authenticated',
  'frame_too_large',
  'frame_invalid',
  'send_failed',
  'attempt_in_progress',
  'attempt_closed',
  'cancelled',
  'app_backgrounded',
  'network_changed',
  'revoked',
  'policy_changed',
  'resource_cleanup_failed',
  'native_failure',
] as const;

export type P2pTransportErrorCode = (typeof P2P_TRANSPORT_ERROR_CODES)[number];

export interface P2pTransportErrorOptions {
  readonly retryable?: boolean;
}

export class P2pTransportError extends Error {
  readonly code: P2pTransportErrorCode;
  readonly retryable: boolean;

  constructor(code: P2pTransportErrorCode, options: P2pTransportErrorOptions = {}) {
    super(code);
    this.name = 'P2pTransportError';
    this.code = code;
    this.retryable = options.retryable ?? retryableByDefault(code);
  }
}

function retryableByDefault(code: P2pTransportErrorCode): boolean {
  return (
    code === 'network_unavailable' ||
    code === 'ice_failed' ||
    code === 'ice_timeout' ||
    code === 'datachannel_failed' ||
    code === 'datachannel_closed' ||
    code === 'candidate_gathering_failed' ||
    code === 'send_failed'
  );
}

const ERROR_CODE_SET = new Set<string>(P2P_TRANSPORT_ERROR_CODES);
const SAFE_NATIVE_CODE_MAP: Readonly<Record<string, P2pTransportErrorCode>> = Object.freeze({
  NotAllowedError: 'permission_denied',
  SecurityError: 'permission_denied',
  NetworkError: 'ice_failed',
  InvalidStateError: 'datachannel_failed',
  OperationError: 'datachannel_failed',
  local_network_permission_denied: 'local_network_permission_denied',
  permission_denied: 'permission_denied',
  network_unavailable: 'network_unavailable',
  candidate_gathering_failed: 'candidate_gathering_failed',
  ice_failed: 'ice_failed',
  ice_timeout: 'ice_timeout',
  datachannel_failed: 'datachannel_failed',
  datachannel_closed: 'datachannel_closed',
  frame_too_large: 'frame_too_large',
  frame_invalid: 'frame_invalid',
  invalid_signaling: 'invalid_signaling',
  unsupported_transport_profile: 'invalid_configuration',
  ticket_expired: 'ticket_expired',
  expired: 'ticket_expired',
  quota_exceeded: 'invalid_signaling',
  protocol_invariant: 'invalid_signaling',
  digest_mismatch: 'invalid_signaling',
  role_mismatch: 'invalid_signaling',
  frame_too_short: 'frame_invalid',
  frame_too_long: 'frame_too_large',
  length_mismatch: 'frame_invalid',
  invalid_format: 'frame_invalid',
  resource_cleanup_failed: 'resource_cleanup_failed',
});

function readSafeIdentifier(error: unknown, key: 'code' | 'name'): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 && value.length <= 96 ? value : null;
}

/**
 * Converts platform exceptions into bounded codes. Raw native messages can
 * contain SDP, addresses, or credentials and are intentionally discarded.
 */
export function normalizeP2pError(
  error: unknown,
  fallback: P2pTransportErrorCode = 'native_failure',
  options: P2pTransportErrorOptions = {},
): P2pTransportError {
  if (error instanceof P2pTransportError) return error;
  const code = readSafeIdentifier(error, 'code');
  if (code !== null) {
    if (ERROR_CODE_SET.has(code)) {
      return new P2pTransportError(code as P2pTransportErrorCode, options);
    }
    const mapped = SAFE_NATIVE_CODE_MAP[code];
    if (mapped !== undefined) return new P2pTransportError(mapped, options);
  }
  const name = readSafeIdentifier(error, 'name');
  if (name !== null) {
    const mapped = SAFE_NATIVE_CODE_MAP[name];
    if (mapped !== undefined) return new P2pTransportError(mapped, options);
  }
  return new P2pTransportError(fallback, options);
}

export function isP2pTransportError(
  error: unknown,
  code?: P2pTransportErrorCode,
): error is P2pTransportError {
  return (
    error instanceof P2pTransportError &&
    (code === undefined || error.code === code)
  );
}
