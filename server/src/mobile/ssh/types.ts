import type { MobileRoute } from "../identity/types.js";

export const SSH_DIRECT_ROUTE_VERSION = "ssh-direct-route-v1" as const;
export const SSH_DIRECT_POLICY_VERSION = "ssh-direct-policy-v1" as const;
export const SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION =
  "windows-openssh-restrictions-v1" as const;
export const SSH_DIRECT_RESTRICTION_BINDING_VERSION =
  "ssh-direct-restriction-binding-v1" as const;

export const SSH_DIRECT_LOOPBACK_HOST = "127.0.0.1" as const;
export const SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT = 8060 as const;
export const SSH_DIRECT_MOBILE_PROTOCOL_PORT = 19443 as const;
export const SSH_DIRECT_MIN_LOOPBACK_PORT = 1024 as const;

export const SSH_DIRECT_HOST_KEY_ALGORITHMS = Object.freeze([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "rsa-sha2-512",
  "rsa-sha2-256",
] as const);

export type SshDirectHostKeyAlgorithm =
  (typeof SSH_DIRECT_HOST_KEY_ALGORITHMS)[number];

export const SSH_DIRECT_DEFAULT_MAX_CONNECTIONS = 4;
export const SSH_DIRECT_MAX_CONNECTIONS = 4;

export const SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS = Object.freeze([
  "publicKeyOnly",
  "shellDenied",
  "execDenied",
  "ptyDenied",
  "sftpDenied",
  "scpDenied",
  "agentForwardingDenied",
  "x11ForwardingDenied",
  "remoteForwardingDenied",
  "dynamicForwardingNonGatewayTargetsDenied",
  "nonGatewayTargetsDenied",
  "fixedGatewayTargetAllowed",
  "disconnectCleansUp",
  "revocationBlocksReconnect",
] as const);

export type SshDirectRestrictionCheckName =
  (typeof SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS)[number];

export type SshDirectRestrictionChecks = Readonly<
  Record<SshDirectRestrictionCheckName, boolean>
>;

export interface SshDirectRestrictionEvidence {
  version: typeof SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION;
  status: "verified" | "unverified" | "failed";
  opensshVersion: string;
  accountKind: "dedicated-non-admin";
  binding: SshDirectRestrictionBinding;
  checks: SshDirectRestrictionChecks;
  evidenceDigest: string;
  verifiedAt: number;
}

export interface SshDirectRestrictionBinding {
  version: typeof SSH_DIRECT_RESTRICTION_BINDING_VERSION;
  sshEndpointHost: string;
  sshEndpointPort: number;
  sshUsername: string;
  mobileProtocolPort: number;
}

export interface SshDirectPolicyEvidence {
  version: typeof SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION;
  opensshVersion: string;
  accountKind: "dedicated-non-admin";
  binding: SshDirectRestrictionBinding;
  evidenceDigest: string;
  verifiedAt: number;
  restrictionsVerified: true;
}

export interface SshDirectRouteDescriptor {
  version: typeof SSH_DIRECT_ROUTE_VERSION;
  host: string;
  port: number;
  username: string;
  hostKeyAlgorithm: SshDirectHostKeyAlgorithm;
  hostKeyFingerprint: string;
  mobileProtocolPort: number;
  forward: {
    mode: "direct-tcpip-fixed";
    destinationHost: typeof SSH_DIRECT_LOOPBACK_HOST;
    destinationPort: number;
    maxConnections: number;
  };
}

export interface SshDirectPolicy {
  version: typeof SSH_DIRECT_POLICY_VERSION;
  descriptor: SshDirectRouteDescriptor;
  evidence: SshDirectPolicyEvidence;
}

export interface SshDirectPolicyInput {
  route: Extract<MobileRoute, { kind: "ssh" }>;
  hostKeyAlgorithm: string;
  evidence: unknown;
  maxConnections?: number;
}

export interface SshDirectPolicyOptions {
  gatewayHttpPort: number;
  now?: number;
}

export interface SshFixedForwardTarget {
  host: string;
  port: number;
}

export interface SshHostKeyPin {
  algorithm: SshDirectHostKeyAlgorithm;
  fingerprint: string;
}

export interface SshHostKeyObservation {
  algorithm: string;
  fingerprint: string;
}
