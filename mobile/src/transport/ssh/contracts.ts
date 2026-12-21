export const SSH_DIRECT_ROUTE_VERSION = 'ssh-direct-route-v1' as const;
export const SSH_DIRECT_POLICY_VERSION = 'ssh-direct-policy-v1' as const;
export const SSH_DIRECT_LOOPBACK_HOST = '127.0.0.1' as const;
export const SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT = 8060 as const;
export const SSH_DIRECT_MIN_LOOPBACK_PORT = 1024 as const;
export const SSH_DIRECT_MAX_CONNECTIONS = 4 as const;
export const SSH_DIRECT_CONNECT_TIMEOUT_MS = 15_000 as const;

export const SSH_DIRECT_HOST_KEY_ALGORITHMS = Object.freeze([
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'rsa-sha2-512',
  'rsa-sha2-256',
] as const);

export type SshDirectHostKeyAlgorithm =
  (typeof SSH_DIRECT_HOST_KEY_ALGORITHMS)[number];

export interface SshDirectRestrictionBinding {
  readonly version: 'ssh-direct-restriction-binding-v1';
  readonly sshEndpointHost: string;
  readonly sshEndpointPort: number;
  readonly sshUsername: string;
  readonly mobileProtocolPort: number;
}

export interface SshDirectPolicyEvidence {
  readonly version: 'windows-openssh-restrictions-v1';
  readonly opensshVersion: string;
  readonly accountKind: 'dedicated-non-admin';
  readonly binding: SshDirectRestrictionBinding;
  readonly evidenceDigest: string;
  readonly verifiedAt: number;
  readonly restrictionsVerified: true;
}

export interface SshDirectPolicy {
  readonly version: typeof SSH_DIRECT_POLICY_VERSION;
  readonly descriptor: {
    readonly version: typeof SSH_DIRECT_ROUTE_VERSION;
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly hostKeyAlgorithm: SshDirectHostKeyAlgorithm;
    readonly hostKeyFingerprint: string;
    readonly mobileProtocolPort: number;
    readonly forward: {
      readonly mode: 'direct-tcpip-fixed';
      readonly destinationHost: typeof SSH_DIRECT_LOOPBACK_HOST;
      readonly destinationPort: number;
      readonly maxConnections: number;
    };
  };
  readonly evidence: SshDirectPolicyEvidence;
}

/**
 * The only request accepted by the native SSH adapter. It carries an opaque
 * credential handle, never a private key, passphrase, shell command or
 * caller-selected forwarding destination.
 */
export interface SshDirectNativeRequest {
  readonly policyVersion: typeof SSH_DIRECT_POLICY_VERSION;
  readonly endpoint: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
  };
  readonly credentialHandle: string;
  readonly hostKey: {
    readonly algorithm: SshDirectHostKeyAlgorithm;
    readonly fingerprint: string;
  };
  readonly forward: {
    readonly mode: 'direct-tcpip-fixed';
    readonly destinationHost: typeof SSH_DIRECT_LOOPBACK_HOST;
    readonly destinationPort: number;
    readonly maxConnections: number;
  };
  readonly connectTimeoutMs: typeof SSH_DIRECT_CONNECT_TIMEOUT_MS;
}

export interface SshDirectNativeTunnel {
  readonly localGatewayUrl: string;
  close(): Promise<void>;
}

/**
 * Narrow native boundary. Implementations may use russh/Nitro or the vetted
 * prototype, but must expose no generic exec, PTY, SFTP, SOCKS, remote-forward
 * or arbitrary forward method.
 */
export interface SshDirectNativeAdapter {
  connectFixedForward(
    request: Readonly<SshDirectNativeRequest>,
  ): Promise<SshDirectNativeTunnel>;
}

export type SshDirectClientState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'blocked'
  | 'revoked'
  | 'degraded';

export type SshDirectClientErrorCode =
  | 'ssh_policy_invalid'
  | 'ssh_credential_handle_invalid'
  | 'ssh_authorization_context_invalid'
  | 'ssh_authorization_rejected'
  | 'ssh_authorization_revoked'
  | 'ssh_session_already_active'
  | 'ssh_session_revoked'
  | 'ssh_native_connect_failed'
  | 'ssh_tunnel_url_invalid'
  | 'ssh_tunnel_close_failed';

const MESSAGE_KEYS: Readonly<Record<SshDirectClientErrorCode, string>> = {
  ssh_policy_invalid: 'mobile.ssh.policy_invalid',
  ssh_credential_handle_invalid: 'mobile.ssh.credential_handle_invalid',
  ssh_authorization_context_invalid: 'mobile.ssh.authorization_context_invalid',
  ssh_authorization_rejected: 'mobile.ssh.authorization_rejected',
  ssh_authorization_revoked: 'mobile.ssh.authorization_revoked',
  ssh_session_already_active: 'mobile.ssh.session_already_active',
  ssh_session_revoked: 'mobile.ssh.session_revoked',
  ssh_native_connect_failed: 'mobile.ssh.native_connect_failed',
  ssh_tunnel_url_invalid: 'mobile.ssh.tunnel_url_invalid',
  ssh_tunnel_close_failed: 'mobile.ssh.tunnel_close_failed',
};

export class SshDirectClientError extends Error {
  readonly code: SshDirectClientErrorCode;
  readonly messageKey: string;

  constructor(code: SshDirectClientErrorCode) {
    super(MESSAGE_KEYS[code]);
    this.name = 'SshDirectClientError';
    this.code = code;
    this.messageKey = MESSAGE_KEYS[code];
  }
}

export function sshDirectClientError(
  code: SshDirectClientErrorCode,
): SshDirectClientError {
  return new SshDirectClientError(code);
}
