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
  readonly hostKeyAlgorithm: SshDirectHostKeyAlgorithm;
}

function translateCredentialError(error: unknown): SshDirectClientError {
  if (error instanceof SshDirectClientError) return error;
  return sshDirectClientError('ssh_credential_unavailable');
}

function assertNativeRouteMatches(
  view: ReturnType<typeof validateSshCredentialPublicView>,
  route: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly hostKeyFingerprint: string;
    readonly mobileProtocolPort: number;
  },
  hostKeyAlgorithm: SshDirectHostKeyAlgorithm,
): void {
  if (
    view.hostKeyAlgorithm !== hostKeyAlgorithm ||
    view.route.host !== route.host ||
    view.route.port !== route.port ||
    view.route.username !== route.username ||
    view.route.hostKeyFingerprint !== route.hostKeyFingerprint ||
    view.route.mobileProtocolPort !== route.mobileProtocolPort
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
}

export function createNativeSshDirectDialer(
  bridge: SovrelSshRuntimeNativeBridge,
  options: NativeSshDialerOptions,
): SshDirectDialer {
  if (!options.hostKeyAlgorithm) {
    throw new TypeError('ssh_host_key_algorithm_required');
  }
  const adapter = createNativeSshDirectAdapter(bridge);
  const hostKeyAlgorithm = options.hostKeyAlgorithm;
  return createSshDirectDialer({
    adapter,
    async resolveDial(input) {
      if (typeof input.gatewayId !== 'string' || input.gatewayId.length === 0) {
        throw sshDirectClientError('ssh_policy_invalid');
      }
      const gatewayId = input.gatewayId;
      const deviceId = input.deviceId;
      let view;
      try {
        if (input.pairing) {
          if (
            typeof input.bootstrapDigest !== 'string' ||
            !/^[0-9a-f]{64}$/.test(input.bootstrapDigest)
          ) {
            throw sshDirectClientError('ssh_policy_invalid');
          }
          view = validateSshCredentialPublicView(
            await bridge.sshRoutePrepare({
              gatewayId: input.gatewayId,
              deviceId: input.deviceId,
              bootstrapDigest: input.bootstrapDigest,
              route: input.route,
              hostKeyAlgorithm,
            }),
            input.deviceId,
          );
          if (view.approvalRevision !== 0) {
            throw sshDirectClientError('ssh_policy_invalid');
          }
          assertNativeRouteMatches(view, input.route, hostKeyAlgorithm);
        } else {
          view = validateSshCredentialPublicView(
            await bridge.sshRouteAuthorize({
              gatewayId: input.gatewayId,
              deviceId: input.deviceId,
              route: input.route,
              hostKeyAlgorithm,
              grantRevision: input.grantRevision,
            }),
            input.deviceId,
          );
          if (view.approvalRevision !== input.grantRevision) {
            throw sshDirectClientError('ssh_policy_invalid');
          }
          assertNativeRouteMatches(view, input.route, hostKeyAlgorithm);
        }
      } catch (error) {
        throw translateCredentialError(error);
      }
      const policy = createGatewayApprovedSshDirectPolicy(
        view.route,
        input.gatewayId,
        view.hostKeyAlgorithm,
      );
      return Object.freeze({
        policy,
        routeHandle: view.routeHandle,
        credentialHandle: view.keyHandle,
        isAuthorized(context: { readonly deviceId: string }): boolean {
          return context.deviceId === view.deviceId;
        },
        async invalidateAuthorization(): Promise<void> {
          let failure: unknown = null;
          try {
            await bridge.sshKeyRevoke({
              routeHandle: view.routeHandle,
              keyHandle: view.keyHandle,
            });
          } catch (error) {
            failure = error;
          }
          try {
            await bridge.sshRoutesRevoke({
              gatewayId,
              deviceId,
            });
          } catch (error) {
            if (failure === null) failure = error;
          }
          if (failure !== null) throw failure;
        },
      });
    },
  });
}

export function createNativeSshRouteDialer(
  bridge: SovrelSshRuntimeNativeBridge,
  options: NativeSshDialerOptions,
): SshRouteDialer {
  return createSshRouteDialerFromDialer(createNativeSshDirectDialer(bridge, options));
}
