import {
  MIN_DEGRADE_WINDOWS,
  MIN_PASS_WINDOWS,
  MIN_RETRY_COOLDOWN_MS,
  MOBILE_PROTOCOL_VERSION,
  P2P_BINDING_VERSION,
  P2P_NOISE_CIPHER_SUITE,
  P2P_NOISE_PROTOCOL_DOMAIN,
  P2P_PAYLOAD_VERSION,
  P2P_QUALITY_POLICY_VERSION,
  P2P_QUALITY_PROBE_VERSION,
  P2P_SIGNALING_VERSION,
  P2P_TRANSPORT_VERSION,
  P2P_WIRE_VERSION,
  TRANSPORT_PROFILE_KINDS,
  type TransportProfileKind,
} from "./constants.js";
import {
  assertAllowedKeys,
  assertNoSensitiveFields,
  assertRecord,
  childPath,
  deepFreeze,
  fail,
  readArray,
  readBoolean,
  readEnum,
  readExactString,
  readExtensions,
  readHexDigest,
  readInteger,
  readOpaqueId,
  readString,
  readUuidV4,
  readVersion,
} from "./validation-core.js";
import type {
  AuthenticationProof,
  CapabilityNegotiation,
  CapabilityReport,
  CandidateTicket,
  IdentityReport,
  P2pBindingMaterial,
  QualityEvaluation,
  QualityPolicy,
  QualityReport,
  RouteGenerationReason,
  RouteGenerationReport,
  RouteGenerationState,
  SupportedProtocolVersions,
} from "./types.js";

const VERSION_WORD_PATTERN = /^[a-z][a-z0-9-]*-v[0-9]{1,3}$/;
const ROUTE_STATES = ["active", "superseded", "revoked", "expired"] as const;
const ROUTE_REASONS = [
  "initial", "new_relay_session", "gateway_restart", "identity_change", "grant_change",
  "capability_change", "policy_change", "device_revoked", "lease_expired",
  "kill_generation", "foreground_reset", "network_change", "explicit_reset",
] as const;

export interface RouteGenerationExpectation {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly routeGeneration: number;
  readonly gatewayKeyEpoch: number;
  readonly deviceKeyEpoch: number;
  readonly grantRevision: number;
  readonly capabilitySetDigest: string;
  readonly p2pPolicyRevision: number;
  readonly killGeneration: number;
}

export function parseRouteGenerationReport(
  input: unknown,
  path = "$",
): RouteGenerationReport {
  assertNoSensitiveFields(input, new Set(), path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "gatewayId",
      "deviceId",
      "relaySessionId",
      "routeGeneration",
      "state",
      "reason",
      "gatewayKeyEpoch",
      "deviceKeyEpoch",
      "grantRevision",
      "capabilitySetDigest",
      "p2pPolicyRevision",
      "killGeneration",
      "issuedAt",
      "expiresAt",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  const gatewayId = readOpaqueId(record, "gatewayId", path);
  const deviceId = readOpaqueId(record, "deviceId", path);
  const relaySessionId = readOpaqueId(record, "relaySessionId", path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const state: RouteGenerationState = readEnum(record, "state", ROUTE_STATES, path);
  const reason: RouteGenerationReason = readEnum(record, "reason", ROUTE_REASONS, path);
  const gatewayKeyEpoch = readInteger(record, "gatewayKeyEpoch", 0, Number.MAX_SAFE_INTEGER, path);
  const deviceKeyEpoch = readInteger(record, "deviceKeyEpoch", 0, Number.MAX_SAFE_INTEGER, path);
  const grantRevision = readInteger(record, "grantRevision", 0, Number.MAX_SAFE_INTEGER, path);
  const capabilitySetDigest = readHexDigest(record, "capabilitySetDigest", path);
  const p2pPolicyRevision = readInteger(
    record,
    "p2pPolicyRevision",
    0,
    Number.MAX_SAFE_INTEGER,
    path,
  );
  const killGeneration = readInteger(record, "killGeneration", 0, Number.MAX_SAFE_INTEGER, path);
  const issuedAt = readInteger(record, "issuedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const expiresAt = readInteger(record, "expiresAt", 1, Number.MAX_SAFE_INTEGER, path);
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 24 * 60 * 60 * 1000) {
    fail("out_of_range", "Route generation report window is invalid", childPath(path, "expiresAt"));
  }
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    gatewayId,
    deviceId,
    relaySessionId,
    routeGeneration,
    state,
    reason,
    gatewayKeyEpoch,
    deviceKeyEpoch,
    grantRevision,
    capabilitySetDigest,
    p2pPolicyRevision,
    killGeneration,
    issuedAt,
    expiresAt,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function assertRouteGenerationCurrent(
  report: RouteGenerationReport,
  expected: RouteGenerationExpectation,
  nowMs: number,
): void {
  if (nowMs < report.issuedAt) fail("future_dated", "Route generation is not active yet", "$.issuedAt");
  if (nowMs >= report.expiresAt) fail("expired", "Route generation report expired", "$.expiresAt");
  if (report.state !== "active") {
    fail("stale_route_generation", `Route generation is ${report.state}`, "$.state");
  }
  const checks: readonly [string, string | number, string | number][] = [
    ["gatewayId", report.gatewayId, expected.gatewayId],
    ["deviceId", report.deviceId, expected.deviceId],
    ["routeGeneration", report.routeGeneration, expected.routeGeneration],
    ["gatewayKeyEpoch", report.gatewayKeyEpoch, expected.gatewayKeyEpoch],
    ["deviceKeyEpoch", report.deviceKeyEpoch, expected.deviceKeyEpoch],
    ["grantRevision", report.grantRevision, expected.grantRevision],
    ["capabilitySetDigest", report.capabilitySetDigest, expected.capabilitySetDigest],
    ["p2pPolicyRevision", report.p2pPolicyRevision, expected.p2pPolicyRevision],
    ["killGeneration", report.killGeneration, expected.killGeneration],
  ];
  for (const [key, actual, wanted] of checks) {
    if (actual !== wanted) {
      fail("stale_route_generation", `Route generation ${key} does not match`, `$.${key}`);
    }
  }
}

export function assertRouteGenerationAdvanced(previous: number, next: number): void {
  if (!Number.isSafeInteger(next) || next <= previous) {
    fail("stale_route_generation", "routeGeneration must strictly increase", "$.routeGeneration");
  }
}

function parseVersionList(
  value: unknown,
  path: string,
): readonly string[] {
  if (!Array.isArray(value)) fail("expected_array", "Expected version array", path);
  if (value.length < 1 || value.length > 8) fail("out_of_range", "Version array size is invalid", path);
  const output: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (
      typeof item !== "string" ||
      item.length < 3 ||
      item.length > 64 ||
      !VERSION_WORD_PATTERN.test(item)
    ) {
      fail("invalid_format", "Invalid protocol version identifier", `${path}[${index}]`);
    }
    if (output.includes(item)) fail("protocol_invariant", "Duplicate protocol version", `${path}[${index}]`);
    output.push(item);
  }
  return Object.freeze(output);
}

export function parseCapabilityReport(input: unknown, path = "$"): CapabilityReport {
  assertNoSensitiveFields(input, new Set(), path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "gatewayId",
      "deviceId",
      "routeGeneration",
      "supportedVersions",
      "supportedTransportProfiles",
      "capabilitySetDigest",
      "issuedAt",
      "expiresAt",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  const gatewayId = readOpaqueId(record, "gatewayId", path);
  const deviceId = readOpaqueId(record, "deviceId", path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const versionsPath = childPath(path, "supportedVersions");
  assertNoSensitiveFields(record.supportedVersions, new Set(), versionsPath);
  const versionsRecord = assertRecord(record.supportedVersions, versionsPath);
  assertAllowedKeys(
    versionsRecord,
    ["binding", "protocol", "transport", "signaling", "payload", "qualityPolicy"],
    [],
    versionsPath,
  );
  const supportedVersions: SupportedProtocolVersions = deepFreeze({
    binding: parseVersionList(versionsRecord.binding, childPath(versionsPath, "binding")),
    protocol: parseVersionList(versionsRecord.protocol, childPath(versionsPath, "protocol")),
    transport: parseVersionList(versionsRecord.transport, childPath(versionsPath, "transport")),
    signaling: parseVersionList(versionsRecord.signaling, childPath(versionsPath, "signaling")),
    payload: parseVersionList(versionsRecord.payload, childPath(versionsPath, "payload")),
    qualityPolicy: parseVersionList(
      versionsRecord.qualityPolicy,
      childPath(versionsPath, "qualityPolicy"),
    ),
  });
  const profiles = readArray(record, "supportedTransportProfiles", 1, 2, path).map((item, index) => {
    const itemPath = childPath(childPath(path, "supportedTransportProfiles"), index);
    if (typeof item !== "string" || !TRANSPORT_PROFILE_KINDS.includes(item as TransportProfileKind)) {
      fail("invalid_format", "Unsupported transport profile", itemPath);
    }
    return item as TransportProfileKind;
  });
  if (new Set(profiles).size !== profiles.length) {
    fail("protocol_invariant", "Transport profiles must be unique", path);
  }
  const capabilitySetDigest = readHexDigest(record, "capabilitySetDigest", path);
  const issuedAt = readInteger(record, "issuedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const expiresAt = readInteger(record, "expiresAt", 1, Number.MAX_SAFE_INTEGER, path);
  if (expiresAt <= issuedAt || expiresAt - issuedAt > 24 * 60 * 60 * 1000) {
    fail("out_of_range", "Capability report window is invalid", childPath(path, "expiresAt"));
  }
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    gatewayId,
    deviceId,
    routeGeneration,
    supportedVersions,
    supportedTransportProfiles: Object.freeze(profiles),
    capabilitySetDigest,
    issuedAt,
    expiresAt,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function negotiateP2pCapabilities(
  local: CapabilityReport,
  remote: CapabilityReport,
  nowMs: number,
): CapabilityNegotiation {
  if (
    local.gatewayId !== remote.gatewayId ||
    local.deviceId !== remote.deviceId ||
    local.routeGeneration !== remote.routeGeneration ||
    local.capabilitySetDigest !== remote.capabilitySetDigest
  ) {
    return Object.freeze({
      compatible: false,
      relayOnly: true,
      reason: "identity_mismatch",
      selectedTransportProfiles: Object.freeze([]),
    });
  }
  if (
    nowMs < local.issuedAt ||
    nowMs >= local.expiresAt ||
    nowMs < remote.issuedAt ||
    nowMs >= remote.expiresAt
  ) {
    return Object.freeze({
      compatible: false,
      relayOnly: true,
      reason: "expired",
      selectedTransportProfiles: Object.freeze([]),
    });
  }
  for (const report of [local, remote]) {
    const versions = report.supportedVersions;
    if (
      !versions.binding.includes(P2P_BINDING_VERSION) ||
      !versions.protocol.includes(MOBILE_PROTOCOL_VERSION) ||
      !versions.transport.includes(P2P_TRANSPORT_VERSION) ||
      !versions.signaling.includes(P2P_SIGNALING_VERSION) ||
      !versions.payload.includes(P2P_PAYLOAD_VERSION) ||
      !versions.qualityPolicy.includes(P2P_QUALITY_POLICY_VERSION)
    ) {
      return Object.freeze({
        compatible: false,
        relayOnly: true,
        reason: "no_common_version",
        selectedTransportProfiles: Object.freeze([]),
      });
    }
  }
  const selectedProfiles = TRANSPORT_PROFILE_KINDS.filter(
    (kind) =>
      local.supportedTransportProfiles.includes(kind) &&
      remote.supportedTransportProfiles.includes(kind),
  );
  if (selectedProfiles.length === 0) {
    return Object.freeze({
      compatible: false,
      relayOnly: true,
      reason: "no_common_transport_profile",
      selectedTransportProfiles: Object.freeze([]),
    });
  }
  return deepFreeze({
    compatible: true,
    relayOnly: false,
    reason: "compatible",
    selectedVersions: {
      binding: P2P_BINDING_VERSION,
      protocol: MOBILE_PROTOCOL_VERSION,
      transport: P2P_TRANSPORT_VERSION,
      signaling: P2P_SIGNALING_VERSION,
      payload: P2P_PAYLOAD_VERSION,
      qualityPolicy: P2P_QUALITY_POLICY_VERSION,
    },
    selectedTransportProfiles: selectedProfiles,
  });
}

function parseAuthenticationProof(input: unknown, path: string): AuthenticationProof {
  assertNoSensitiveFields(input, new Set(), path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "cipherSuite",
      "protocolDomain",
      "initiatorRole",
      "responderRole",
      "initiatorEphemeralKeyDigest",
      "responderEphemeralKeyDigest",
      "handshakeDigest",
    ],
    [],
    path,
  );
  readExactString(record, "cipherSuite", P2P_NOISE_CIPHER_SUITE, path);
  const protocolDomain = readString(record, "protocolDomain", path, {
    minChars: P2P_NOISE_PROTOCOL_DOMAIN.length,
    maxChars: P2P_NOISE_PROTOCOL_DOMAIN.length,
    allowControl: true,
  });
  if (protocolDomain !== P2P_NOISE_PROTOCOL_DOMAIN) {
    fail("unsupported_version", "Unexpected P2P Noise protocol domain", childPath(path, "protocolDomain"));
  }
  readExactString(record, "initiatorRole", "mobile", path);
  readExactString(record, "responderRole", "gateway", path);
  return deepFreeze({
    cipherSuite: P2P_NOISE_CIPHER_SUITE,
    protocolDomain: P2P_NOISE_PROTOCOL_DOMAIN,
    initiatorRole: "mobile",
    responderRole: "gateway",
    initiatorEphemeralKeyDigest: readHexDigest(
      record,
      "initiatorEphemeralKeyDigest",
      path,
    ),
    responderEphemeralKeyDigest: readHexDigest(
      record,
      "responderEphemeralKeyDigest",
      path,
    ),
    handshakeDigest: readHexDigest(record, "handshakeDigest", path),
  });
}

export function parseIdentityReport(input: unknown, path = "$"): IdentityReport {
  assertNoSensitiveFields(input, new Set(), path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "gatewayId",
      "deviceId",
      "gatewayKeyEpoch",
      "deviceKeyEpoch",
      "grantRevision",
      "routeGeneration",
      "p2pSessionId",
      "connectionNonce",
      "p2pBindingDigest",
      "authenticationProof",
      "authState",
      "authenticatedAt",
      "expiresAt",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  const gatewayId = readOpaqueId(record, "gatewayId", path);
  const deviceId = readOpaqueId(record, "deviceId", path);
  const gatewayKeyEpoch = readInteger(record, "gatewayKeyEpoch", 0, Number.MAX_SAFE_INTEGER, path);
  const deviceKeyEpoch = readInteger(record, "deviceKeyEpoch", 0, Number.MAX_SAFE_INTEGER, path);
  const grantRevision = readInteger(record, "grantRevision", 0, Number.MAX_SAFE_INTEGER, path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const connectionNonce = readHexDigest(record, "connectionNonce", path, { nonZero: true });
  const p2pBindingDigest = readHexDigest(record, "p2pBindingDigest", path);
  const authenticationProof = parseAuthenticationProof(
    record.authenticationProof,
    childPath(path, "authenticationProof"),
  );
  readExactString(record, "authState", "authenticated", path);
  const authenticatedAt = readInteger(record, "authenticatedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const expiresAt = readInteger(record, "expiresAt", 1, Number.MAX_SAFE_INTEGER, path);
  if (expiresAt <= authenticatedAt) {
    fail("out_of_range", "expiresAt must be after authenticatedAt", childPath(path, "expiresAt"));
  }
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    gatewayId,
    deviceId,
    gatewayKeyEpoch,
    deviceKeyEpoch,
    grantRevision,
    routeGeneration,
    p2pSessionId,
    connectionNonce,
    p2pBindingDigest,
    authenticationProof,
    authState: "authenticated",
    authenticatedAt,
    expiresAt,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function verifyIdentityReport(
  report: IdentityReport,
  ticket: CandidateTicket,
  material: P2pBindingMaterial,
  nowMs: number,
): void {
  if (nowMs < report.authenticatedAt) fail("future_dated", "Identity proof is not active yet", "$");
  if (nowMs >= report.expiresAt) fail("expired", "Identity proof expired", "$.expiresAt");
  if (
    report.gatewayId !== ticket.gatewayId ||
    report.deviceId !== ticket.deviceId ||
    report.gatewayKeyEpoch !== ticket.gatewayKeyEpoch ||
    report.deviceKeyEpoch !== ticket.deviceKeyEpoch ||
    report.grantRevision !== ticket.grantRevision ||
    report.routeGeneration !== ticket.routeGeneration ||
    report.p2pSessionId !== ticket.p2pSessionId ||
    report.connectionNonce !== ticket.connectionNonce ||
    report.p2pBindingDigest !== material.p2pBindingDigest
  ) {
    fail("digest_mismatch", "Identity proof does not match the current session scope", "$");
  }
}

export function parseQualityPolicy(input: unknown, path = "$"): QualityPolicy {
  assertNoSensitiveFields(input, new Set(), path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "policyVersion",
      "policyRevision",
      "killGeneration",
      "minRelayValidSamples",
      "minDirectValidSamples",
      "windowDurationMs",
      "minRttImprovementBps",
      "minThroughputGainBps",
      "maxP95RegressionBps",
      "maxFailureRatioBps",
      "consecutivePassWindows",
      "consecutiveDegradeWindows",
      "retryCooldownMs",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  readExactString(record, "policyVersion", P2P_QUALITY_POLICY_VERSION, path);
  const policyRevision = readInteger(record, "policyRevision", 0, Number.MAX_SAFE_INTEGER, path);
  const killGeneration = readInteger(record, "killGeneration", 0, Number.MAX_SAFE_INTEGER, path);
  const minRelayValidSamples = readInteger(record, "minRelayValidSamples", 1, 100_000, path);
  const minDirectValidSamples = readInteger(record, "minDirectValidSamples", 1, 100_000, path);
  const windowDurationMs = readInteger(record, "windowDurationMs", 1_000, 3_600_000, path);
  const minRttImprovementBps = readInteger(record, "minRttImprovementBps", 0, 10_000, path);
  const minThroughputGainBps = readInteger(record, "minThroughputGainBps", 0, 10_000, path);
  if (minRttImprovementBps === 0 && minThroughputGainBps === 0) {
    fail("protocol_invariant", "At least one quality improvement threshold must be positive", path);
  }
  const maxP95RegressionBps = readInteger(record, "maxP95RegressionBps", 0, 10_000, path);
  const maxFailureRatioBps = readInteger(record, "maxFailureRatioBps", 0, 10_000, path);
  const consecutivePassWindows = readInteger(
    record,
    "consecutivePassWindows",
    MIN_PASS_WINDOWS,
    100,
    path,
  );
  const consecutiveDegradeWindows = readInteger(
    record,
    "consecutiveDegradeWindows",
    MIN_DEGRADE_WINDOWS,
    100,
    path,
  );
  const retryCooldownMs = readInteger(
    record,
    "retryCooldownMs",
    MIN_RETRY_COOLDOWN_MS,
    24 * 60 * 60 * 1000,
    path,
  );
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision,
    killGeneration,
    minRelayValidSamples,
    minDirectValidSamples,
    windowDurationMs,
    minRttImprovementBps,
    minThroughputGainBps,
    maxP95RegressionBps,
    maxFailureRatioBps,
    consecutivePassWindows,
    consecutiveDegradeWindows,
    retryCooldownMs,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function parseQualityReport(input: unknown, path = "$"): QualityReport {
  assertNoSensitiveFields(input, new Set(), path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "policyVersion",
      "policyRevision",
      "killGeneration",
      "routeGeneration",
      "p2pSessionId",
      "p2pBindingDigest",
      "path",
      "windowIndex",
      "comparedNetworkStateDigest",
      "probeVersion",
      "windowStartedAt",
      "windowEndedAt",
      "completeWindow",
      "validSamples",
      "failedSamples",
      "timeoutSamples",
      "rttP50Micros",
      "rttP95Micros",
      "throughputBytesPerSecond",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  readExactString(record, "policyVersion", P2P_QUALITY_POLICY_VERSION, path);
  const policyRevision = readInteger(record, "policyRevision", 0, Number.MAX_SAFE_INTEGER, path);
  const killGeneration = readInteger(record, "killGeneration", 0, Number.MAX_SAFE_INTEGER, path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const p2pBindingDigest = readHexDigest(record, "p2pBindingDigest", path);
  const pathKind = readEnum(record, "path", ["relay", "direct"] as const, path);
  const windowIndex = readInteger(record, "windowIndex", 0, Number.MAX_SAFE_INTEGER, path);
  const comparedNetworkStateDigest = readHexDigest(
    record,
    "comparedNetworkStateDigest",
    path,
  );
  readExactString(record, "probeVersion", P2P_QUALITY_PROBE_VERSION, path);
  const windowStartedAt = readInteger(record, "windowStartedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const windowEndedAt = readInteger(record, "windowEndedAt", 1, Number.MAX_SAFE_INTEGER, path);
  if (windowEndedAt <= windowStartedAt) {
    fail("out_of_range", "Quality window must have positive duration", childPath(path, "windowEndedAt"));
  }
  const completeWindow = readBoolean(record, "completeWindow", undefined, path);
  const validSamples = readInteger(record, "validSamples", 0, 1_000_000, path);
  const failedSamples = readInteger(record, "failedSamples", 0, 1_000_000, path);
  const timeoutSamples = readInteger(record, "timeoutSamples", 0, 1_000_000, path);
  const rttP50Micros = readInteger(record, "rttP50Micros", 0, Number.MAX_SAFE_INTEGER, path);
  const rttP95Micros = readInteger(record, "rttP95Micros", 0, Number.MAX_SAFE_INTEGER, path);
  if (rttP95Micros < rttP50Micros) {
    fail("protocol_invariant", "rttP95Micros must be at least rttP50Micros", childPath(path, "rttP95Micros"));
  }
  const throughputBytesPerSecond = readInteger(
    record,
    "throughputBytesPerSecond",
    0,
    Number.MAX_SAFE_INTEGER,
    path,
  );
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    policyVersion: P2P_QUALITY_POLICY_VERSION,
    policyRevision,
    killGeneration,
    routeGeneration,
    p2pSessionId,
    p2pBindingDigest,
    path: pathKind,
    windowIndex,
    comparedNetworkStateDigest,
    probeVersion: P2P_QUALITY_PROBE_VERSION,
    windowStartedAt,
    windowEndedAt,
    completeWindow,
    validSamples,
    failedSamples,
    timeoutSamples,
    rttP50Micros,
    rttP95Micros,
    throughputBytesPerSecond,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function failureRatioBps(report: QualityReport): number {
  const total = report.validSamples + report.failedSamples + report.timeoutSamples;
  if (total === 0) return 10_000;
  return Math.floor(((report.failedSamples + report.timeoutSamples) * 10_000) / total);
}

function rejectedQuality(
  reason: QualityEvaluation["reason"],
  rttImprovementBps: number,
  throughputGainBps: number,
  p95RegressionBps: number,
  relayFailureRatioBps: number,
  directFailureRatioBps: number,
): QualityEvaluation {
  return deepFreeze({
    accepted: false,
    reason,
    rttImprovementBps,
    throughputGainBps,
    p95RegressionBps,
    relayFailureRatioBps,
    directFailureRatioBps,
  });
}

export function evaluateQualityPair(
  policy: QualityPolicy,
  relay: QualityReport,
  direct: QualityReport,
): QualityEvaluation {
  if (
    relay.path !== "relay" ||
    direct.path !== "direct" ||
    relay.policyRevision !== policy.policyRevision ||
    direct.policyRevision !== policy.policyRevision ||
    relay.killGeneration !== policy.killGeneration ||
    direct.killGeneration !== policy.killGeneration
  ) {
    return rejectedQuality("policy_mismatch", 0, 0, 0, 0, 0);
  }
  if (
    relay.routeGeneration !== direct.routeGeneration ||
    relay.p2pSessionId !== direct.p2pSessionId ||
    relay.p2pBindingDigest !== direct.p2pBindingDigest ||
    relay.windowIndex !== direct.windowIndex ||
    relay.comparedNetworkStateDigest !== direct.comparedNetworkStateDigest ||
    relay.windowStartedAt !== direct.windowStartedAt ||
    relay.windowEndedAt !== direct.windowEndedAt
  ) {
    return rejectedQuality("network_mismatch", 0, 0, 0, 0, 0);
  }
  const duration = relay.windowEndedAt - relay.windowStartedAt;
  if (duration < policy.windowDurationMs || !relay.completeWindow || !direct.completeWindow) {
    return rejectedQuality("window_incomplete", 0, 0, 0, 0, 0);
  }
  if (
    relay.validSamples < policy.minRelayValidSamples ||
    direct.validSamples < policy.minDirectValidSamples
  ) {
    return rejectedQuality("insufficient_samples", 0, 0, 0, 0, 0);
  }
  const relayFailure = failureRatioBps(relay);
  const directFailure = failureRatioBps(direct);
  const rttImprovementBps =
    relay.rttP50Micros === 0
      ? 0
      : Math.floor(
          ((relay.rttP50Micros - direct.rttP50Micros) * 10_000) / relay.rttP50Micros,
        );
  const throughputGainBps =
    relay.throughputBytesPerSecond === 0
      ? 0
      : Math.floor(
          ((direct.throughputBytesPerSecond - relay.throughputBytesPerSecond) * 10_000) /
            relay.throughputBytesPerSecond,
        );
  const p95RegressionBps =
    direct.rttP95Micros <= relay.rttP95Micros || relay.rttP95Micros === 0
      ? 0
      : Math.floor(
          ((direct.rttP95Micros - relay.rttP95Micros) * 10_000) / relay.rttP95Micros,
        );
  if (
    relayFailure > policy.maxFailureRatioBps ||
    directFailure > policy.maxFailureRatioBps
  ) {
    return rejectedQuality(
      "failure_ratio_exceeded",
      rttImprovementBps,
      throughputGainBps,
      p95RegressionBps,
      relayFailure,
      directFailure,
    );
  }
  if (p95RegressionBps > policy.maxP95RegressionBps) {
    return rejectedQuality(
      "p95_regression",
      rttImprovementBps,
      throughputGainBps,
      p95RegressionBps,
      relayFailure,
      directFailure,
    );
  }
  const rttImproved =
    direct.rttP50Micros < relay.rttP50Micros &&
    rttImprovementBps >= policy.minRttImprovementBps;
  const throughputImproved =
    direct.throughputBytesPerSecond > relay.throughputBytesPerSecond &&
    throughputGainBps >= policy.minThroughputGainBps;
  if (!rttImproved && !throughputImproved) {
    return rejectedQuality(
      "not_improved",
      rttImprovementBps,
      throughputGainBps,
      p95RegressionBps,
      relayFailure,
      directFailure,
    );
  }
  return deepFreeze({
    accepted: true,
    reason: "accepted",
    rttImprovementBps,
    throughputGainBps,
    p95RegressionBps,
    relayFailureRatioBps: relayFailure,
    directFailureRatioBps: directFailure,
  });
}
