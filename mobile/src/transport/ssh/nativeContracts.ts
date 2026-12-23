import type { SshRouteDescriptor } from '../../security/contracts';
import type {
  SshDirectHostKeyAlgorithm,
  SshDirectNativeRequest,
} from './contracts';

export type NativeSshBytePayload =
  | ArrayBuffer
  | ArrayBufferView
  | readonly number[];

export interface NativeSshOpenResult {
  readonly handleId: string;
  readonly localGatewayUrl?: string | null;
}

export type NativeSshPollResult =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'data'; readonly bytes: NativeSshBytePayload }
  | { readonly kind: 'closed'; readonly code?: string };

export interface SshDirectNativeBridge {
  readonly contractVersion: 1;
  sshOpenFixedForward(
    request: Readonly<SshDirectNativeRequest>,
  ): Promise<NativeSshOpenResult>;
  sshPoll(handleId: string, timeoutMs: number): Promise<NativeSshPollResult>;
  sshSend(handleId: string, frame: NativeSshBytePayload): Promise<void>;
  sshClose(handleId: string): Promise<void>;
}

export interface SshCredentialPublicView {
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeId: string;
  readonly routeDigest: string;
  readonly hostKeyAlgorithm: SshDirectHostKeyAlgorithm;
  readonly route: SshRouteDescriptor;
  readonly algorithm: 'ssh-ed25519';
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly revision: number;
  readonly approvalRevision: number;
  readonly createdAt: number;
  readonly rotatedAt?: number;
}

export interface SshRoutePrepareInput {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly route: SshRouteDescriptor;
  readonly hostKeyAlgorithm?: SshDirectHostKeyAlgorithm;
}

export interface SshRouteAuthorizeInput {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly route: SshRouteDescriptor;
  readonly hostKeyAlgorithm?: SshDirectHostKeyAlgorithm;
  readonly grantRevision: number;
}

export interface SshRoutesRevokeInput {
  readonly gatewayId: string;
  readonly deviceId: string;
}

export interface SshAuthorizedKeyProofPayload {
  readonly v: 1;
  readonly type: 'mobile-ssh-authorized-key';
  readonly action: 'upsert' | 'remove';
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly bootstrapDigest: string;
  readonly route: SshRouteDescriptor;
  readonly routeHandle: string;
  readonly keyHandle: string;
  readonly publicKey: string;
  readonly issuedAt: number;
  readonly nonce: string;
}
