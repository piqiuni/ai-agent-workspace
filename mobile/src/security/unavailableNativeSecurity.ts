import {
  NativeSecurityError,
  type NativeSecurityAdapter,
} from './contracts';

/**
 * Capability fence used only when native-module resolution reports a missing
 * or incompatible module. Connection actions fail visibly instead of falling
 * back to a software key or an in-memory credential.
 */
export function createUnavailableNativeSecurityAdapter(): NativeSecurityAdapter {
  const unavailable = async (): Promise<never> => {
    throw new NativeSecurityError('native_security_unavailable');
  };
  return {
    getOrCreateDeviceIdentity: unavailable,
    verifyGatewayIdentity: unavailable,
    beginPairingEnrollment: unavailable,
    probePairing: unavailable,
    revokeDevice: unavailable,
    markPairingSubmitted: unavailable,
    applyPairingDecision: unavailable,
    getRelayCredentialStatus: unavailable,
    applyRelayCredentialRefresh: unavailable,
  };
}
