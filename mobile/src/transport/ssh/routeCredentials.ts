import type { SovrelSshRuntimeNativeBridge } from '../../security/nativeRuntimeBridge';
import type { SshRouteDescriptor } from '../../security/contracts';
import type { SshDirectHostKeyAlgorithm } from './contracts';
import { SshDirectNativeError as NativeError } from './contracts';
import { validateSshCredentialPublicView } from './nativeBridge';
import type { SshCredentialPublicView } from './nativeContracts';

const DEVICE_ID = /^dev:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const GATEWAY_ID = /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]{68}$/;

export interface SshCredentialPreparation {
  readonly view: SshCredentialPublicView;
  readonly authorizedKeysLine: string;
}

export interface SshAuthorizedKeyInstallRequest {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly route: SshRouteDescriptor;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly publicKey: string;
  readonly authorizedKeysLine: string;
}

export type SshAuthorizedKeyUploader = (
  request: SshAuthorizedKeyInstallRequest,
) => Promise<void> | void;

export interface SshRouteCredentialManager {
  prepare(input: {
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly bootstrapDigest: string;
    readonly route: SshRouteDescriptor;
    readonly hostKeyAlgorithm?: SshDirectHostKeyAlgorithm;
  }): Promise<SshCredentialPreparation>;
  authorize(input: {
    readonly gatewayId: string;
    readonly deviceId: string;
    readonly route: SshRouteDescriptor;
    readonly hostKeyAlgorithm?: SshDirectHostKeyAlgorithm;
    readonly grantRevision: number;
  }): Promise<SshCredentialPublicView>;
  export(input: {
    readonly deviceId: string;
    readonly routeHandle: string;
  }): Promise<SshCredentialPublicView>;
  rotate(input: {
    readonly deviceId: string;
    readonly routeHandle: string;
  }): Promise<SshCredentialPublicView>;
  revoke(input: {
    readonly routeHandle: string;
    readonly keyHandle?: string;
  }): Promise<void>;
  revokeGateway(input: {
    readonly gatewayId: string;
    readonly deviceId: string;
  }): Promise<void>;
}

export function formatSshAuthorizedKeysLine(
  route: SshRouteDescriptor,
  publicKey: string,
): string {
  if (
    !route ||
    route.kind !== 'ssh' ||
    !Number.isSafeInteger(route.mobileProtocolPort) ||
    route.mobileProtocolPort < 1_024 ||
    route.mobileProtocolPort > 65_535 ||
    route.mobileProtocolPort === 8_060 ||
    route.mobileProtocolPort === route.port ||
    typeof route.username !== 'string' ||
    !route.username.toLowerCase().startsWith('sovrel-mobile-') ||
    !PUBLIC_KEY.test(publicKey)
  ) {
    throw new NativeError('ssh_credential_unavailable');
  }
  return `restrict,port-forwarding,permitopen="127.0.0.1:${route.mobileProtocolPort}" ${publicKey}`;
}

function validateView(
  value: unknown,
  input: { gatewayId?: string; deviceId: string },
): SshCredentialPublicView {
  const view = validateSshCredentialPublicView(value, input.deviceId);
  if (
    !DEVICE_ID.test(input.deviceId) ||
    !view.route.username.toLowerCase().startsWith('sovrel-mobile-') ||
    (input.gatewayId !== undefined &&
      (!GATEWAY_ID.test(input.gatewayId) || view.gatewayId !== input.gatewayId))
  ) {
    throw new NativeError('ssh_credential_unavailable');
  }
  return view;
}

export function createNativeSshCredentialManager(
  bridge: SovrelSshRuntimeNativeBridge,
  options: { readonly hostKeyAlgorithm: SshDirectHostKeyAlgorithm },
): SshRouteCredentialManager {
  if (!options?.hostKeyAlgorithm) {
    throw new TypeError('ssh_host_key_algorithm_required');
  }
  const hostKeyAlgorithm = options.hostKeyAlgorithm;
  const manager: SshRouteCredentialManager = {
    async prepare(input) {
      const algorithm = input.hostKeyAlgorithm ?? hostKeyAlgorithm;
      const view = validateView(
        await bridge.sshRoutePrepare({
          ...input,
          hostKeyAlgorithm: algorithm,
        }),
        input,
      );
      if (
        view.hostKeyAlgorithm !== algorithm ||
        view.route.host !== input.route.host ||
        view.route.port !== input.route.port ||
        view.route.username !== input.route.username ||
        view.route.hostKeyFingerprint !== input.route.hostKeyFingerprint ||
        view.route.mobileProtocolPort !== input.route.mobileProtocolPort
      ) {
        throw new NativeError('ssh_credential_unavailable');
      }
      return Object.freeze({
        view,
        authorizedKeysLine: formatSshAuthorizedKeysLine(
          view.route,
          view.publicKey,
        ),
      });
    },
    async authorize(input) {
      const algorithm = input.hostKeyAlgorithm ?? hostKeyAlgorithm;
      const view = validateView(
        await bridge.sshRouteAuthorize({
          ...input,
          hostKeyAlgorithm: algorithm,
        }),
        input,
      );
      if (
        view.hostKeyAlgorithm !== algorithm ||
        view.route.host !== input.route.host ||
        view.route.port !== input.route.port ||
        view.route.username !== input.route.username ||
        view.route.hostKeyFingerprint !== input.route.hostKeyFingerprint ||
        view.route.mobileProtocolPort !== input.route.mobileProtocolPort ||
        view.approvalRevision !== input.grantRevision
      ) {
        throw new NativeError('ssh_credential_unavailable');
      }
      return view;
    },
    async export(input) {
      return validateView(
        await bridge.sshKeyExport({ routeHandle: input.routeHandle }),
        { deviceId: input.deviceId },
      );
    },
    async rotate(input) {
      return validateView(
        await bridge.sshKeyRotate({ routeHandle: input.routeHandle }),
        { deviceId: input.deviceId },
      );
    },
    async revoke(input) {
      await bridge.sshKeyRevoke(input);
    },
    async revokeGateway(input) {
      await bridge.sshRoutesRevoke(input);
    },
  };
  return Object.freeze(manager);
}
