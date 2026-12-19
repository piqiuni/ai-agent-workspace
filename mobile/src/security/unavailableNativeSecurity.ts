import {
  NativeSecurityError,
  type NativeSecurityAdapter,
} from './contracts';

/**
 * Default adapter for JS-only shell builds. A Development Build installs the
 * native implementation; until then connection actions fail visibly instead
 * of falling back to a software key or an in-memory credential.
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
    issueRelayJoinCredential: unavailable,
  };
}
