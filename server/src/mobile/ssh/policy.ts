import net from "node:net";

import { sshDirectPolicyError } from "./errors.js";
import {
  isSupportedSshHostKeyAlgorithm,
  normalizeSshHostKeyFingerprint,
} from "./fingerprint.js";
import {
  SSH_DIRECT_DEFAULT_MAX_CONNECTIONS,
  SSH_DIRECT_GATEWAY_DESTINATION,
  SSH_DIRECT_MAX_CONNECTIONS,
  SSH_DIRECT_POLICY_VERSION,
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION,
  SSH_DIRECT_ROUTE_VERSION,
  type SshDirectPolicy,
  type SshDirectPolicyEvidence,
  type SshDirectPolicyInput,
  type SshDirectRestrictionEvidence,
  type SshFixedForwardTarget,
} from "./types.js";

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
    const octets = lowered.split(".").map((part) => Number(part));
    const first = octets[0]!;
    const second = octets[1]!;
    if (
      first === 0 ||
      first === 127 ||
      first >= 224 ||
      (first === 169 && second === 254)
    ) {
      throw sshDirectPolicyError("ssh_route_descriptor_invalid");
    }
    return lowered;
  }
  if (family === 6) {
    if (
      lowered === "::" ||
      lowered === "::1" ||
      lowered.startsWith("fe8") ||
      lowered.startsWith("fe9") ||
      lowered.startsWith("fea") ||
      lowered.startsWith("feb") ||
      lowered.startsWith("ff")
    ) {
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
    value === SSH_DIRECT_GATEWAY_DESTINATION.port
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

function validateRestrictionChecks(value: unknown): void {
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
}

function validateRestrictionEvidence(
  input: unknown,
  now: number,
): SshDirectPolicyEvidence {
  if (
    !isRecord(input) ||
    !exactKeys(input, [
      "version",
      "status",
      "opensshVersion",
      "accountKind",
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
  validateRestrictionChecks(evidence.checks);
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
  return {
    version: SSH_DIRECT_RESTRICTION_EVIDENCE_VERSION,
    opensshVersion,
    accountKind: "dedicated-non-admin",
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
  options: { now?: number } = {},
): SshDirectPolicy {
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
    !exactKeys(route, ["kind", "host", "port", "username", "hostKeyFingerprint"]) ||
    route.kind !== "ssh"
  ) {
    throw sshDirectPolicyError("ssh_route_descriptor_invalid");
  }
  const host = normalizeSshGatewayHost(route.host);
  const port = normalizeSshPort(route.port);
  const username = normalizeRestrictedPrincipal(route.username);
  if (!isSupportedSshHostKeyAlgorithm(input.hostKeyAlgorithm)) {
    throw sshDirectPolicyError("ssh_host_key_algorithm_unsupported");
  }
  const hostKeyFingerprint = normalizeSshHostKeyFingerprint(
    route.hostKeyFingerprint,
  );
  const maxConnections = normalizeConnectionLimit(input.maxConnections);
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const evidence = validateRestrictionEvidence(input.evidence, now);
  return Object.freeze({
    version: SSH_DIRECT_POLICY_VERSION,
    descriptor: Object.freeze({
      version: SSH_DIRECT_ROUTE_VERSION,
      host,
      port,
      username,
      hostKeyAlgorithm: input.hostKeyAlgorithm,
      hostKeyFingerprint,
      forward: Object.freeze({
        mode: "direct-tcpip-fixed",
        destinationHost: SSH_DIRECT_GATEWAY_DESTINATION.host,
        destinationPort: SSH_DIRECT_GATEWAY_DESTINATION.port,
        maxConnections,
      }),
    }),
    evidence: Object.freeze(evidence),
  });
}

export function assertFixedSshForwardTarget(
  target: SshFixedForwardTarget,
): SshFixedForwardTarget {
  if (
    !isRecord(target) ||
    !exactKeys(target, ["host", "port"]) ||
    target.host !== SSH_DIRECT_GATEWAY_DESTINATION.host ||
    target.port !== SSH_DIRECT_GATEWAY_DESTINATION.port
  ) {
    throw sshDirectPolicyError("ssh_forward_target_rejected");
  }
  return SSH_DIRECT_GATEWAY_DESTINATION;
}
