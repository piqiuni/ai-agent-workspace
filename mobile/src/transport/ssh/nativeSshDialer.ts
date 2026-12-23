import type { SovrelSshRuntimeNativeBridge } from '../../security/nativeRuntimeBridge';
import {
  SshDirectClientError,
  sshDirectClientError,
  type SshDirectDialer,
  type SshDirectHostKeyAlgorithm,
} from './contracts';
import { createSshDirectDialer } from './dialer';
import { createGatewayApprovedSshDirectPolicy } from './nativeAdapter';
import {
  createNativeSshDirectAdapter,
  validateSshCredentialPublicView,
} from './nativeBridge';
import { createSshRouteDialerFromDialer, type SshRouteDialer } from './routeDialer';

export interface NativeSshDialerOptions {
  readonly hostKeyAlgorithm?: SshDirectHostKeyAlgorithm;
}

function translateCredentialError(error: unknown): SshDirectClientError {
  if (error instanceof SshDirectClientError) return error;
  return sshDirectClientError('ssh_credential_unavailable');
}

export function createNativeSshDirectDialer(
  bridge: SovrelSshRuntimeNativeBridge,
  options: NativeSshDialerOptions = {},
): SshDirectDialer {
  const adapter = createNativeSshDirectAdapter(bridge);
  return createSshDirectDialer({
    adapter,
    async resolveDial(input) {
      if (typeof input.gatewayId !== 'string' || input.gatewayId.length === 0) {
        throw sshDirectClientError('ssh_policy_invalid');
      }
      let view;
      try {
        view = validateSshCredentialPublicView(
          await bridge.sshKeyEnsure({ deviceId: input.deviceId }),
          input.deviceId,
        );
      } catch (error) {
        throw translateCredentialError(error);
      }
      const policy = createGatewayApprovedSshDirectPolicy(
        input.route,
        input.gatewayId,
        options.hostKeyAlgorithm,
      );
      return Object.freeze({
        policy,
        credentialHandle: view.keyHandle,
        isAuthorized(context: { readonly deviceId: string }): boolean {
          return context.deviceId === view.deviceId;
        },
      });
    },
  });
}

export function createNativeSshRouteDialer(
  bridge: SovrelSshRuntimeNativeBridge,
  options: NativeSshDialerOptions = {},
): SshRouteDialer {
  return createSshRouteDialerFromDialer(createNativeSshDirectDialer(bridge, options));
}
