export type GatewayFailureKind =
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'offline'
  | 'revoked'
  | 'auth-rejected'
  | 'unknown-result';

export function classifyGatewayFailure(error: unknown): GatewayFailureKind | null {
  if (!error || typeof error !== 'object') return null;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  if (code === 'permission-denied') return 'permission-denied';
  if (code === 'unsupported-capability' || code === 'unsupported-method') {
    return 'unsupported';
  }
  if (code === 'incompatible') return 'incompatible';
  if (code === 'offline' || code === 'transport-unavailable') return 'offline';
  if (code === 'revoked') return 'revoked';
  if (code === 'auth-rejected') return 'auth-rejected';
  if (
    code === 'unknown' ||
    code === 'operation-outcome-unknown' ||
    code === 'not-ready'
  ) {
    return 'unknown-result';
  }
  return null;
}
