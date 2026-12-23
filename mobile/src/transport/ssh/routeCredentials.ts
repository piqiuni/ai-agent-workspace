import type { SovrelSshRuntimeNativeBridge } from '../../security/nativeRuntimeBridge';
import type {
  DevicePublicBundle,
  MobileGrant,
  MobilePairingBootstrap,
  SshRouteDescriptor,
} from '../../security/contracts';
import type { SshDirectHostKeyAlgorithm } from './contracts';
import { SshDirectNativeError as NativeError } from './contracts';
import { validateSshCredentialPublicView } from './nativeBridge';
import type {
  SshAuthorizedKeyProofPayload,
  SshCredentialPublicView,
} from './nativeContracts';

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
  readonly keyFingerprint?: string;
  readonly authorizedKeysLine: string;
  readonly authorization?: SshAuthorizedKeyAuthorization;
}

export interface SshAuthorizedKeyRemovalRequest {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly route: SshRouteDescriptor;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly publicKey: string;
  readonly keyFingerprint?: string;
  readonly authorization?: SshAuthorizedKeyAuthorization;
}

export interface SshPairingAuthorizedKeyAuthorization {
  readonly kind: 'pairing-enrollment';
  readonly bootstrap: MobilePairingBootstrap;
  readonly devicePublicBundle: DevicePublicBundle;
  readonly requestedGrants: readonly MobileGrant[];
  readonly nonce: string;
  readonly issuedAt: number;
  readonly signature: string;
  readonly mutationSignature: string;
}

export interface SshDeviceAuthorizedKeyAuthorization {
  readonly kind: 'device';
  readonly action: 'upsert' | 'remove';
  readonly nonce: string;
  readonly issuedAt: number;
  readonly signature: string;
}

export type SshAuthorizedKeyAuthorization =
  | SshPairingAuthorizedKeyAuthorization
  | SshDeviceAuthorizedKeyAuthorization;

export type SshAuthorizedKeyUploadFunction = (
  request: SshAuthorizedKeyInstallRequest,
) => Promise<void> | void;

export type SshAuthorizedKeyUploader = SshAuthorizedKeyUploadFunction & {
  readonly remove?: (request: SshAuthorizedKeyRemovalRequest) => Promise<void> | void;
  readonly cleanup?: (request: SshAuthorizedKeyRemovalRequest) => Promise<void> | void;
};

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
  signAuthorizedKeyMutation?(
    input: Readonly<SshAuthorizedKeyProofPayload>,
  ): Promise<string>;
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
    !route.username.startsWith('sovrel-mobile-') ||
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
    !view.route.username.startsWith('sovrel-mobile-') ||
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
    ...(typeof bridge.signSshAuthorizedKeyMutation === 'function'
      ? {
          async signAuthorizedKeyMutation(input: Readonly<SshAuthorizedKeyProofPayload>) {
            const result = await bridge.signSshAuthorizedKeyMutation!(input);
            if (
              !result ||
              typeof result.signature !== 'string' ||
              !/^[A-Za-z0-9_-]{86}$/.test(result.signature)
            ) {
              throw new NativeError('ssh_credential_unavailable');
            }
            return result.signature;
          },
        }
      : {}),
  };
  return Object.freeze(manager);
}
