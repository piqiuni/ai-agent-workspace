import net from "node:net";

import { sshDirectPolicyError } from "./errors.js";
import { sshDirectRestrictionEvidenceDigest } from "./evidence.js";
import {
  isSupportedSshHostKeyAlgorithm,
  normalizeSshHostKeyFingerprint,
} from "./fingerprint.js";
import {
  SSH_DIRECT_DEFAULT_MAX_CONNECTIONS,
  SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT,
  SSH_DIRECT_LOOPBACK_HOST,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_MIN_LOOPBACK_PORT,
  SSH_DIRECT_POLICY_VERSION,
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  SSH_DIRECT_RESTRICTION_BINDING_VERSION,
  SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION,
  SSH_DIRECT_ROUTE_VERSION,
  type SshDirectPolicy,
  type SshDirectPolicyEvidence,
  type SshDirectPolicyInput,
  type SshDirectPolicyOptions,
  type SshDirectRestrictionBinding,
  type SshDirectRestrictionChecks,
  type SshDirectRestrictionEvidence,
  type SshFixedForwardTarget,
} from "./types.js";
import { isDeniedSshGatewayIp } from "./ipAddress.js";
import type { MobileRoute } from "../identity/types.js";

const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{2,63}$/;
const DENIED_ACCOUNT_NAMES = new Set([
  "administrator",
  "admin",
  "root",
  "system",
  "guest",
  "defaultaccount",
  "wdagutilityaccount",
]);
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const WINDOWS_OPENSSH_VERSION =
  /^OpenSSH_for_Windows_(\d+)\.(\d+)(?:p\d+)?(?:,\s*.+)?$/;
const VERIFIED_POLICIES = new WeakMap<
  object,
  { readonly gatewayHttpPort: number; readonly mobileProtocolPort: number }
>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === required.length && required.every((key) => keys.includes(key));
}

function hasControlOrWhitespace(value: string): boolean {
  return /[\u0000-\u0020\u007f]/.test(value);
}

export function normalizeSshGatewayHost(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 253 ||
    value.trim() !== value ||
    hasControlOrWhitespace(value) ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("@") ||
    value.includes("%") ||
    value.startsWith("[")
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  const trimmed = value.endsWith(".") ? value.slice(0, -1) : value;
  const lowered = trimmed.toLowerCase();
  if (!lowered || lowered === "localhost" || lowered.endsWith(".localhost")) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  const family = net.isIP(lowered);
  if (family === 4) {
    if (isDeniedSshGatewayIp(lowered)) {
      throw sshDirectPolicyError("ssh_route_descriptor_invalid");
    }
    return lowered;
  }
  if (family === 6) {
    if (isDeniedSshGatewayIp(lowered)) {
      throw sshDirectPolicyError("ssh_route_descriptor_invalid");
    }
    return lowered;
  }
  if (/^[0-9.]+$/.test(lowered)) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  const labels = lowered.split(".");
  if (labels.some((label) => !DNS_LABEL.test(label))) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  return lowered;
}

function normalizeSshPort(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 65_535 ||
    value === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  return value;
}

function normalizeGatewayHttpPort(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 65_535
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  return value;
}

function normalizeMobileProtocolPort(
  value: unknown,
  sshPort: number,
  gatewayHttpPort: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < SSH_DIRECT_MIN_LOOPBACK_PORT ||
    value > 65_535 ||
    value === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    value === gatewayHttpPort ||
    value === sshPort
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  return value;
}

function normalizeRestrictedPrincipal(value: unknown): string {
  if (typeof value !== "string" || !USERNAME_PATTERN.test(value)) {
    throw sshDirectPolicyError("ssh_account_not_restricted");
  }
  if (DENIED_ACCOUNT_NAMES.has(value.toLowerCase())) {
    throw sshDirectPolicyError("ssh_account_not_restricted");
  }
  if (!value.toLowerCase().startsWith("sovrel-mobile-")) {
    throw sshDirectPolicyError("ssh_account_not_restricted");
  }
  return value;
}

function parseWindowsOpenSshVersion(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 160 || /[\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  const match = WINDOWS_OPENSSH_VERSION.exec(value);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return major > 9 || (major === 9 && minor >= 5) ? value : null;
}

function validateRestrictionChecks(value: unknown): SshDirectRestrictionChecks {
  if (!isRecord(value)) {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.length ||
    !SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.every((key) => keys.includes(key))
  ) {
    throw sshDirectPolicyError("ssh_restriction_checks_incomplete");
  }
  for (const key of SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS) {
    if (value[key] !== true) {
      throw sshDirectPolicyError("ssh_restriction_checks_incomplete");
    }
  }
  return value as unknown as SshDirectRestrictionChecks;
}

function validateRestrictionEvidence(
  input: unknown,
  now: number,
  expectedBinding: SshDirectRestrictionBinding,
): SshDirectPolicyEvidence {
  if (
    !isRecord(input) ||
    !exactKeys(input, [
      "version",
      "status",
      "opensshVersion",
      "accountKind",
      "binding",
      "checks",
      "evidenceDigest",
      "verifiedAt",
    ])
  ) {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  const evidence = input as unknown as Partial<SshDirectRestrictionEvidence>;
  if (evidence.version !== SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION) {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  if (evidence.status !== "verified") {
    throw sshDirectPolicyError("ssh_direct_unverified");
  }
  const opensshVersion = parseWindowsOpenSshVersion(evidence.opensshVersion);
  if (!opensshVersion || evidence.accountKind !== "dedicated-non-admin") {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  const checks = validateRestrictionChecks(evidence.checks);
  const binding = evidence.binding;
  if (
    !isRecord(binding) ||
    !exactKeys(binding, [
      "version",
      "sshEndpointHost",
      "sshEndpointPort",
      "sshUsername",
      "mobileProtocolPort",
    ]) ||
    binding.version !== SSH_DIRECT_RESTRICTION_BINDING_VERSION ||
    binding.sshEndpointHost !== expectedBinding.sshEndpointHost ||
    binding.sshEndpointPort !== expectedBinding.sshEndpointPort ||
    binding.sshUsername !== expectedBinding.sshUsername ||
    binding.mobileProtocolPort !== expectedBinding.mobileProtocolPort
  ) {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  if (
    typeof evidence.evidenceDigest !== "string" ||
    !SHA256_HEX.test(evidence.evidenceDigest) ||
    typeof evidence.verifiedAt !== "number" ||
    !Number.isSafeInteger(evidence.verifiedAt) ||
    evidence.verifiedAt <= 0 ||
    evidence.verifiedAt > now + 5 * 60_000
  ) {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  const verifiedEvidence = {
    version: SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION,
    status: "verified" as const,
    opensshVersion,
    accountKind: "dedicated-non-admin" as const,
    binding: expectedBinding,
    checks,
    verifiedAt: evidence.verifiedAt,
  };
  if (
    sshDirectRestrictionEvidenceDigest(verifiedEvidence) !== evidence.evidenceDigest
  ) {
    throw sshDirectPolicyError("ssh_restriction_evidence_invalid");
  }
  return {
    version: SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION,
    opensshVersion,
    accountKind: "dedicated-non-admin",
    binding: Object.freeze({ ...expectedBinding }),
    evidenceDigest: evidence.evidenceDigest,
    verifiedAt: evidence.verifiedAt,
    restrictionsVerified: true,
  };
}

function normalizeConnectionLimit(value: unknown): number {
  if (value === undefined) return SSH_DIRECT_DEFAULT_MAX_CONNECTIONS;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > SSH_DIRECT_MAX_CONNECTIONS
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  return value;
}

/**
 * Produces the only connectable SSH Direct policy. Unverified OpenSSH
 * restrictions, privileged accounts, non-whitelisted host-key algorithms, or
 * any forwarding destination other than the Gateway loopback port fail closed.
 */
export function createSshDirectPolicy(
  input: SshDirectPolicyInput,
  options: SshDirectPolicyOptions,
): SshDirectPolicy {
  if (!isRecord(options) || !("gatewayHttpPort" in options)) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  if (!isRecord(input) || !isRecord(input.route)) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  const allowedInputKeys = ["route", "hostKeyAlgorithm", "evidence", "maxConnections"];
  for (const key of Object.keys(input)) {
    if (!allowedInputKeys.includes(key)) {
      throw sshDirectPolicyError("ssh_route_descriptor_invalid");
    }
  }
  const route = input.route;
  if (
    !exactKeys(route, [
      "kind",
      "host",
      "port",
      "username",
      "hostKeyFingerprint",
      "mobileProtocolPort",
    ]) ||
    route.kind !== "ssh"
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  const host = normalizeSshGatewayHost(route.host);
  const port = normalizeSshPort(route.port);
  const gatewayHttpPort = normalizeGatewayHttpPort(options.gatewayHttpPort);
  const mobileProtocolPort = normalizeMobileProtocolPort(
    route.mobileProtocolPort,
    port,
    gatewayHttpPort,
  );
  const username = normalizeRestrictedPrincipal(route.username);
  if (!isSupportedSshHostKeyAlgorithm(input.hostKeyAlgorithm)) {
    throw sshDirectPolicyError("ssh_host_key_algorithm_unsupported");
  }
  const hostKeyFingerprint = normalizeSshHostKeyFingerprint(
    route.hostKeyFingerprint,
  );
  const maxConnections = normalizeConnectionLimit(input.maxConnections);
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const evidence = validateRestrictionEvidence(input.evidence, now, Object.freeze({
    version: SSH_DIRECT_RESTRICTION_BINDING_VERSION,
    sshEndpointHost: host,
    sshEndpointPort: port,
    sshUsername: username,
    mobileProtocolPort,
  }));
  const policy: SshDirectPolicy = Object.freeze({
    version: SSH_DIRECT_POLICY_VERSION,
    descriptor: Object.freeze({
      version: SSH_DIRECT_ROUTE_VERSION,
      host,
      port,
      username,
      hostKeyAlgorithm: input.hostKeyAlgorithm,
      hostKeyFingerprint,
      mobileProtocolPort,
      forward: Object.freeze({
        mode: "direct-tcpip-fixed",
        destinationHost: SSH_DIRECT_LOOPBACK_HOST,
        destinationPort: mobileProtocolPort,
        maxConnections,
      }),
    }),
    evidence: Object.freeze(evidence),
  });
  VERIFIED_POLICIES.set(
    policy,
    Object.freeze({ gatewayHttpPort, mobileProtocolPort }),
  );
  return policy;
}

export function assertVerifiedSshDirectPolicy(
  policy: SshDirectPolicy,
  expected: {
    readonly gatewayHttpPort: number;
    readonly mobileProtocolPort: number;
  },
): void {
  const metadata = isRecord(policy) ? VERIFIED_POLICIES.get(policy) : undefined;
  if (
    !metadata ||
    policy.version !== SSH_DIRECT_POLICY_VERSION ||
    metadata.gatewayHttpPort !== expected.gatewayHttpPort ||
    metadata.mobileProtocolPort !== expected.mobileProtocolPort ||
    !isRecord(policy.descriptor) ||
    !isRecord(policy.evidence) ||
    policy.descriptor.mobileProtocolPort !== expected.mobileProtocolPort ||
    policy.descriptor.mobileProtocolPort === expected.gatewayHttpPort ||
    policy.evidence.restrictionsVerified !== true ||
    policy.evidence.accountKind !== "dedicated-non-admin"
  ) {
    throw sshDirectPolicyError("ssh_direct_unverified");
  }
}

export function sshRouteMatchesPolicy(
  route: MobileRoute,
  policy: SshDirectPolicy,
): boolean {
  if (
    !isRecord(route) ||
    route.kind !== "ssh" ||
    !isRecord(policy) ||
    !isRecord(policy.descriptor)
  ) {
    return false;
  }
  try {
    return (
      route.host.toLowerCase() === policy.descriptor.host.toLowerCase() &&
      route.port === policy.descriptor.port &&
      route.username === policy.descriptor.username &&
      normalizeSshHostKeyFingerprint(route.hostKeyFingerprint) ===
        policy.descriptor.hostKeyFingerprint &&
      route.mobileProtocolPort === policy.descriptor.mobileProtocolPort
    );
  } catch {
    return false;
  }
}

export function sshRoutesAllowedByPolicy(
  policy: SshDirectPolicy,
  routes: readonly MobileRoute[],
): boolean {
  if (!Array.isArray(routes)) return false;
  return routes.every((route) => {
    if (!isRecord(route)) return false;
    return route.kind !== "ssh" || sshRouteMatchesPolicy(route as MobileRoute, policy);
  });
}

export function assertFixedSshForwardTarget(
  target: SshFixedForwardTarget,
  expectedDestinationPort: number,
): SshFixedForwardTarget {
  const port = normalizeGatewayHttpPort(expectedDestinationPort);
  if (
    !isRecord(target) ||
    !exactKeys(target, ["host", "port"]) ||
    port === SSH_DIRECT_DEFAULT_GATEWAY_HTTP_PORT ||
    port < SSH_DIRECT_MIN_LOOPBACK_PORT ||
    target.host !== SSH_DIRECT_LOOPBACK_HOST ||
    target.port !== port
  ) {
    throw sshDirectPolicyError("ssh_forward_target_rejected");
  }
  return Object.freeze({ host: SSH_DIRECT_LOOPBACK_HOST, port });
}
