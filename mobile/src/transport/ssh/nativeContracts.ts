import type { SshDirectNativeRequest } from './contracts';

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
  readonly keyHandle: string;
  readonly deviceId: string;
  readonly algorithm: 'ssh-ed25519';
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly revision: number;
  readonly createdAt: number;
  readonly rotatedAt?: number;
}
