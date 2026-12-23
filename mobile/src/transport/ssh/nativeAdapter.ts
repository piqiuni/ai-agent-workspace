import type { SshRouteDescriptor } from '../../security/contracts';
import {
  SSH_DIRECT_CONNECT_TIMEOUT_MS,
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  SSH_DIRECT_GATEWAY_EVIDENCE_VERSION,
  SSH_DIRECT_HOST_KEY_ALGORITHMS,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_MIN_LOOPBACK_PORT,
  SSH_DIRECT_POLICY_VERSION,
  SSH_DIRECT_ROUTE_VERSION,
  sshDirectClientError,
  type SshDirectHostKeyAlgorithm,
  type SshDirectNativeRequest,
  type SshDirectPolicy,
} from './contracts';
import { isDeniedSshGatewayIp } from './ipAddress';

const CREDENTIAL_HANDLE_PATTERN =
  /^sshkey:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ROUTE_HANDLE_PATTERN =
  /^sshroute:v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/;
const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{2,63}$/;
const DENIED_ACCOUNTS = new Set([
  'administrator',
  'admin',
  'root',
  'system',
  'guest',
  'defaultaccount',
  'wdagutilityaccount',
]);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const HOST_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;
const GATEWAY_ID_PATTERN =
  /^gw:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface UnknownRecord {
  readonly [key: string]: unknown;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHostKeyAlgorithm(value: unknown): value is SshDirectHostKeyAlgorithm {
  return (
    typeof value === 'string' &&
    (SSH_DIRECT_HOST_KEY_ALGORITHMS as readonly string[]).includes(value)
  );
}

function validPolicyHost(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 253) return false;
  const lowered = value.toLowerCase();
  const deniedIp = isDeniedSshGatewayIp(lowered);
  if (deniedIp !== null) return !deniedIp;
  if (lowered.includes(':') || /^[0-9.]+$/.test(lowered)) return false;
  if (!HOST_PATTERN.test(value)) return false;
  return (
    lowered !== 'localhost' &&
    !lowered.endsWith('.localhost') &&
    !lowered.startsWith('127.') &&
    lowered !== '::1' &&
    lowered !== '::' &&
    !value.includes('..')
  );
}

function validMobileProtocolPort(value: unknown, sshPort: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= SSH_DIRECT_MIN_LOOPBACK_PORT &&
    value <= 65_535 &&
    value !== SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT &&
    value !== sshPort
  );
}

export function isOpaqueSshCredentialHandle(value: unknown): value is string {
  return typeof value === 'string' && CREDENTIAL_HANDLE_PATTERN.test(value);
}

export function assertOpaqueSshCredentialHandle(value: unknown): string {
  if (!isOpaqueSshCredentialHandle(value)) {
    throw sshDirectClientError('ssh_credential_handle_invalid');
  }
  return value;
}

export function assertOpaqueSshRouteHandle(value: unknown): string {
  if (typeof value !== 'string' || !ROUTE_HANDLE_PATTERN.test(value)) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  return value;
}

export function assertSshDirectNativeRequest(
  value: unknown,
): asserts value is SshDirectNativeRequest {
  if (!isRecord(value)) throw sshDirectClientError('ssh_policy_invalid');
  const endpoint = value.endpoint;
  const hostKey = value.hostKey;
  const forward = value.forward;
  if (!isRecord(endpoint) || !isRecord(hostKey) || !isRecord(forward)) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  if (
    value.policyVersion !== SSH_DIRECT_POLICY_VERSION ||
    typeof value.routeHandle !== 'string' ||
    !ROUTE_HANDLE_PATTERN.test(value.routeHandle) ||
    !isOpaqueSshCredentialHandle(value.credentialHandle) ||
    (value.purpose !== 'pairing' && value.purpose !== 'gateway') ||
    !validPolicyHost(endpoint.host) ||
    typeof endpoint.port !== 'number' ||
    !Number.isSafeInteger(endpoint.port) ||
    endpoint.port < 1 ||
    endpoint.port > 65_535 ||
    endpoint.port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    typeof endpoint.username !== 'string' ||
    !USERNAME_PATTERN.test(endpoint.username) ||
    DENIED_ACCOUNTS.has(endpoint.username.toLowerCase()) ||
    !endpoint.username.toLowerCase().startsWith('sovrel-mobile-') ||
    !isHostKeyAlgorithm(hostKey.algorithm) ||
    typeof hostKey.fingerprint !== 'string' ||
    !FINGERPRINT_PATTERN.test(hostKey.fingerprint) ||
    forward.mode !== 'direct-tcpip-fixed' ||
    forward.destinationHost !== SSH_DIRECT_LOOPBACK_HOST ||
    typeof forward.destinationPort !== 'number' ||
    !Number.isSafeInteger(forward.destinationPort) ||
    forward.destinationPort < SSH_DIRECT_MIN_LOOPBACK_PORT ||
    forward.destinationPort > 65_535 ||
    forward.destinationPort === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    forward.destinationPort === endpoint.port ||
    typeof forward.maxConnections !== 'number' ||
    !Number.isSafeInteger(forward.maxConnections) ||
    forward.maxConnections < 1 ||
    forward.maxConnections > SSH_DIRECT_MAX_CONNECTIONS ||
    value.connectTimeoutMs !== SSH_DIRECT_CONNECT_TIMEOUT_MS
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
}

function assertValidPolicy(value: unknown): asserts value is SshDirectPolicy {
  if (!isRecord(value) || value.version !== SSH_DIRECT_POLICY_VERSION) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  const descriptor = value.descriptor;
  const evidence = value.evidence;
  if (!isRecord(descriptor) || !isRecord(evidence)) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  if (
    descriptor.version !== SSH_DIRECT_ROUTE_VERSION ||
    !validPolicyHost(descriptor.host) ||
    typeof descriptor.port !== 'number' ||
    !Number.isSafeInteger(descriptor.port) ||
    descriptor.port < 1 ||
    descriptor.port > 65_535 ||
    descriptor.port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    typeof descriptor.username !== 'string' ||
    !USERNAME_PATTERN.test(descriptor.username) ||
    DENIED_ACCOUNTS.has(descriptor.username.toLowerCase()) ||
    !descriptor.username.toLowerCase().startsWith('sovrel-mobile-') ||
    !isHostKeyAlgorithm(descriptor.hostKeyAlgorithm) ||
    typeof descriptor.hostKeyFingerprint !== 'string' ||
    !FINGERPRINT_PATTERN.test(descriptor.hostKeyFingerprint) ||
    !validMobileProtocolPort(descriptor.mobileProtocolPort, descriptor.port)
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  const forward = descriptor.forward;
  if (
    !isRecord(forward) ||
    forward.mode !== 'direct-tcpip-fixed' ||
    forward.destinationHost !== SSH_DIRECT_LOOPBACK_HOST ||
    forward.destinationPort !== descriptor.mobileProtocolPort ||
    typeof forward.maxConnections !== 'number' ||
    !Number.isSafeInteger(forward.maxConnections) ||
    forward.maxConnections < 1 ||
    forward.maxConnections > SSH_DIRECT_MAX_CONNECTIONS
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  const binding = evidence.binding;
  if (
    !isRecord(binding) ||
    binding.version !== 'ssh-direct-restriction-binding-v1' ||
    binding.sshEndpointHost !== descriptor.host ||
    binding.sshEndpointPort !== descriptor.port ||
    binding.sshUsername !== descriptor.username ||
    binding.mobileProtocolPort !== descriptor.mobileProtocolPort
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  if (evidence.version === SSH_DIRECT_GATEWAY_EVIDENCE_VERSION) {
    if (
      Object.keys(evidence).sort().join(',') !== 'binding,gatewayId,version' ||
      typeof evidence.gatewayId !== 'string' ||
      !GATEWAY_ID_PATTERN.test(evidence.gatewayId)
    ) {
      throw sshDirectClientError('ssh_policy_invalid');
    }
  } else if (evidence.version === 'windows-openssh-restrictions-v1') {
    if (
      evidence.restrictionsVerified !== true ||
      evidence.accountKind !== 'dedicated-non-admin' ||
      typeof evidence.opensshVersion !== 'string' ||
      !/^OpenSSH_for_Windows_(?:9\.(?:[5-9]|\d{2,})|(?:[1-9]\d+)\.\d+)(?:p\d+)?(?:,.*)?$/.test(
        evidence.opensshVersion,
      ) ||
      typeof evidence.evidenceDigest !== 'string' ||
      !SHA256_HEX.test(evidence.evidenceDigest) ||
      typeof evidence.verifiedAt !== 'number' ||
      !Number.isSafeInteger(evidence.verifiedAt) ||
      evidence.verifiedAt <= 0
    ) {
      throw sshDirectClientError('ssh_policy_invalid');
    }
  } else {
    throw sshDirectClientError('ssh_policy_invalid');
  }
}

export function assertSshDirectPolicyMatchesRoute(
  policy: SshDirectPolicy,
  route: SshRouteDescriptor,
  gatewayId?: string,
): void {
  assertValidPolicy(policy);
  const descriptor = policy.descriptor;
  if (
    route.kind !== 'ssh' ||
    route.host !== descriptor.host ||
    route.port !== descriptor.port ||
    route.username !== descriptor.username ||
    route.hostKeyFingerprint !== descriptor.hostKeyFingerprint ||
    route.mobileProtocolPort !== descriptor.mobileProtocolPort
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  if (
    policy.evidence.version === SSH_DIRECT_GATEWAY_EVIDENCE_VERSION &&
    (typeof gatewayId !== 'string' ||
      !GATEWAY_ID_PATTERN.test(gatewayId) ||
      policy.evidence.gatewayId !== gatewayId)
  ) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
}

export function createGatewayApprovedSshDirectPolicy(
  route: SshRouteDescriptor,
  gatewayId: string,
  hostKeyAlgorithm: SshDirectHostKeyAlgorithm,
): SshDirectPolicy {
  if (!isRecord(route) || !GATEWAY_ID_PATTERN.test(gatewayId)) {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  const descriptor = {
    version: SSH_DIRECT_ROUTE_VERSION,
    host: route.host,
    port: route.port,
    username: route.username,
    hostKeyAlgorithm,
    hostKeyFingerprint: route.hostKeyFingerprint,
    mobileProtocolPort: route.mobileProtocolPort,
    forward: {
      mode: 'direct-tcpip-fixed' as const,
      destinationHost: SSH_DIRECT_LOOPBACK_HOST,
      destinationPort: route.mobileProtocolPort,
      maxConnections: SSH_DIRECT_MAX_CONNECTIONS,
    },
  };
  const policy: SshDirectPolicy = {
    version: SSH_DIRECT_POLICY_VERSION,
    descriptor,
    evidence: {
      version: SSH_DIRECT_GATEWAY_EVIDENCE_VERSION,
      gatewayId,
      binding: {
        version: 'ssh-direct-restriction-binding-v1',
        sshEndpointHost: route.host,
        sshEndpointPort: route.port,
        sshUsername: route.username,
        mobileProtocolPort: route.mobileProtocolPort,
      },
    },
  };
  assertSshDirectPolicyMatchesRoute(policy, route, gatewayId);
  return Object.freeze({
    ...policy,
    descriptor: Object.freeze({ ...descriptor, forward: Object.freeze(descriptor.forward) }),
    evidence: Object.freeze({ ...policy.evidence, binding: Object.freeze(policy.evidence.binding) }),
  });
}

export function buildSshDirectNativeRequest(
  policy: SshDirectPolicy,
  credentialHandle: unknown,
  routeHandle: unknown,
  purpose: SshDirectNativeRequest['purpose'],
): SshDirectNativeRequest {
  assertValidPolicy(policy);
  const handle = assertOpaqueSshCredentialHandle(credentialHandle);
  const approvedRouteHandle = assertOpaqueSshRouteHandle(routeHandle);
  if (purpose !== 'pairing' && purpose !== 'gateway') {
    throw sshDirectClientError('ssh_policy_invalid');
  }
  const descriptor = policy.descriptor;
  const request: SshDirectNativeRequest = {
    policyVersion: SSH_DIRECT_POLICY_VERSION,
    routeHandle: approvedRouteHandle,
    endpoint: {
      host: descriptor.host,
      port: descriptor.port,
      username: descriptor.username,
    },
    credentialHandle: handle,
    purpose,
    hostKey: {
      algorithm: descriptor.hostKeyAlgorithm,
      fingerprint: descriptor.hostKeyFingerprint,
    },
    forward: {
      mode: 'direct-tcpip-fixed',
      destinationHost: SSH_DIRECT_LOOPBACK_HOST,
      destinationPort: descriptor.mobileProtocolPort,
      maxConnections: descriptor.forward.maxConnections,
    },
    connectTimeoutMs: SSH_DIRECT_CONNECT_TIMEOUT_MS,
  };
  assertSshDirectNativeRequest(request);
  return request;
}

/**
 * Accepts only the native adapter's HTTP loopback result. The local listener
 * must not be a public address, URL credential, arbitrary path, or the Gateway
 * port itself.
 */
export function normalizeLocalSshGatewayUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 80 || value.trim() !== value) {
    throw sshDirectClientError('ssh_tunnel_url_invalid');
  }
  const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/?$/.exec(value);
  if (!match) {
    throw sshDirectClientError('ssh_tunnel_url_invalid');
  }
  const port = Number(match[1]);
  if (
    !Number.isSafeInteger(port) ||
    port < 1024 ||
    port > 65_535 ||
    port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT
  ) {
    throw sshDirectClientError('ssh_tunnel_url_invalid');
  }
  return `http://127.0.0.1:${port}`;
}
