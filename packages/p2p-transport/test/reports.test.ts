import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_LEASE_MS,
  P2pContractError,
  assertRouteGenerationAdvanced,
  assertRouteGenerationCurrent,
  assertSwitchAllowed,
  deriveP2pStages,
  evaluateQualityPair,
  negotiateP2pCapabilities,
  parseCapabilityReport,
  parseIdentityReport,
  parseLeaseReport,
  parseP2pSessionSnapshot,
  parseQualityPolicy,
  parseQualityReport,
  parseRouteGenerationReport,
  verifyIdentityReport,
  verifyLeaseReport,
} from "../src/index.js";
import type { P2pStageEvidence } from "../src/index.js";
import {
  DIGEST_A,
  DIGEST_B,
  DIGEST_C,
  SESSION_ID,
  makeBinding,
  makeQualityPolicy,
  makeQualityReport,
  makeTicket,
} from "./fixtures.js";

function expectCode(callback: () => unknown, code: P2pContractError["code"]): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof P2pContractError);
    assert.equal(error.code, code);
    return true;
  });
}

function routeInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    gatewayId: "gateway.fixture-1",
    deviceId: "device.fixture-1",
    relaySessionId: "relay.session-1",
    routeGeneration: 42,
    state: "active",
    reason: "new_relay_session",
    gatewayKeyEpoch: 7,
    deviceKeyEpoch: 9,
    grantRevision: 12,
    capabilitySetDigest: DIGEST_A,
    p2pPolicyRevision: 4,
    killGeneration: 3,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_800_000_060_000,
    ...overrides,
  };
}

function routeExpected(overrides: Record<string, unknown> = {}) {
  return {
    gatewayId: "gateway.fixture-1",
    deviceId: "device.fixture-1",
    routeGeneration: 42,
    gatewayKeyEpoch: 7,
    deviceKeyEpoch: 9,
    grantRevision: 12,
    capabilitySetDigest: DIGEST_A,
    p2pPolicyRevision: 4,
    killGeneration: 3,
    ...overrides,
  };
}

function capabilityInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    gatewayId: "gateway.fixture-1",
    deviceId: "device.fixture-1",
    routeGeneration: 42,
    supportedVersions: {
      binding: ["p2p-binding-v1"],
      protocol: ["mobile-protocol-v1"],
      transport: ["p2p-transport-v1"],
      signaling: ["p2p-signaling-v1"],
      payload: ["p2p-payload-v1"],
      qualityPolicy: ["p2p-quality-policy-v1"],
    },
    supportedTransportProfiles: ["primary-v1", "werift-fallback-v1"],
    capabilitySetDigest: DIGEST_A,
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_800_000_060_000,
    ...overrides,
  };
}

function identityInput(p2pBindingDigest: string, overrides: Record<string, unknown> = {}) {
  return {
    v: 1,
    gatewayId: "gateway.fixture-1",
    deviceId: "device.fixture-1",
    gatewayKeyEpoch: 7,
    deviceKeyEpoch: 9,
    grantRevision: 12,
    routeGeneration: 42,
    p2pSessionId: SESSION_ID,
    connectionNonce: "11".repeat(32),
    p2pBindingDigest,
    authenticationProof: {
      cipherSuite: "Noise_IK_25519_ChaChaPoly_BLAKE2s",
      protocolDomain: "SovrelMobileE2EE/p2p/v1\0",
      initiatorRole: "mobile",
      responderRole: "gateway",
      initiatorEphemeralKeyDigest: DIGEST_A,
      responderEphemeralKeyDigest: DIGEST_B,
      handshakeDigest: DIGEST_C,
    },
    authState: "authenticated",
    authenticatedAt: 1_800_000_001_000,
    expiresAt: 1_800_000_030_000,
    ...overrides,
  };
}

function leaseInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    p2pSessionId: SESSION_ID,
    routeGeneration: 42,
    grantRevision: 12,
    p2pPolicyRevision: 4,
    killGeneration: 3,
    p2pBindingDigest: makeBinding().p2pBindingDigest,
    sessionStartedAt: 1_800_000_001_000,
    issuedAt: 1_800_000_003_000,
    expiresAt: 1_800_000_063_000,
    absoluteExpiresAt: 1_800_000_001_000 + MAX_LEASE_MS,
    ...overrides,
  };
}

const ALL_EVIDENCE: P2pStageEvidence = {
  finalBindingVerified: true,
  qualityPolicyAccepted: true,
  routeGenerationCurrent: true,
  leaseValid: true,
  policyCurrent: true,
  relayHealthy: true,
  noInFlightWrites: true,
  noOutcomeUnknownWrites: true,
  newConnectionEpochPrepared: true,
};

function snapshotInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    p2pSessionId: SESSION_ID,
    routeGeneration: 42,
    sessionScopeDigest: DIGEST_A,
    signalingBindingDigest: DIGEST_B,
    p2pBindingDigest: DIGEST_C,
    candidateState: "complete",
    iceState: "connected",
    authState: "authenticated",
    qualityState: "passed",
    switchState: "preparing",
    effectivePath: "relay",
    evidence: ALL_EVIDENCE,
    updatedAt: 1_800_000_005_000,
    ...overrides,
  };
}

test("route generation reports are monotonic and reject stale epoch/grant/capability/policy/kill values", () => {
  const report = parseRouteGenerationReport(routeInput());
  const now = 1_800_000_004_000;
  assertRouteGenerationCurrent(report, routeExpected(), now);
  assertRouteGenerationAdvanced(41, 42);
  expectCode(() => assertRouteGenerationAdvanced(42, 42), "stale_route_generation");

  for (const reportOverride of [
    routeInput({ routeGeneration: 41 }),
    routeInput({ gatewayKeyEpoch: 6 }),
    routeInput({ deviceKeyEpoch: 8 }),
    routeInput({ grantRevision: 11 }),
    routeInput({ capabilitySetDigest: DIGEST_B }),
    routeInput({ p2pPolicyRevision: 3 }),
    routeInput({ killGeneration: 2 }),
  ]) {
    expectCode(
      () =>
        assertRouteGenerationCurrent(
          parseRouteGenerationReport(reportOverride),
          routeExpected(),
          now,
        ),
      "stale_route_generation",
    );
  }
  expectCode(
    () => assertRouteGenerationCurrent(parseRouteGenerationReport(routeInput({ state: "superseded" })), routeExpected(), now),
    "stale_route_generation",
  );
  expectCode(
    () => assertRouteGenerationCurrent(report, routeExpected(), report.expiresAt),
    "expired",
  );
  expectCode(() => parseRouteGenerationReport(routeInput({ secret: "x" })), "sensitive_field");
  expectCode(() => parseRouteGenerationReport(routeInput({ v: 2 })), "unsupported_version");
});

test("capability negotiation only selects exact common v1 contracts and otherwise stays Relay-only", () => {
  const local = parseCapabilityReport(capabilityInput());
  const remote = parseCapabilityReport(
    capabilityInput({ supportedTransportProfiles: ["primary-v1", "werift-fallback-v1"] }),
  );
  const now = 1_800_000_004_000;
  const ok = negotiateP2pCapabilities(local, remote, now);
  assert.equal(ok.compatible, true);
  assert.equal(ok.relayOnly, false);
  assert.deepEqual(ok.selectedTransportProfiles, ["primary-v1", "werift-fallback-v1"]);
  assert.equal(ok.selectedVersions?.signaling, "p2p-signaling-v1");

  const unknownRemote = parseCapabilityReport(
    capabilityInput({
      supportedVersions: {
        ...(capabilityInput().supportedVersions as object),
        protocol: ["mobile-protocol-v2"],
      },
    }),
  );
  assert.deepEqual(negotiateP2pCapabilities(local, unknownRemote, now), {
    compatible: false,
    relayOnly: true,
    reason: "no_common_version",
    selectedTransportProfiles: [],
  });
  const primaryOnly = parseCapabilityReport(
    capabilityInput({ supportedTransportProfiles: ["primary-v1"] }),
  );
  const fallbackOnly = parseCapabilityReport(
    capabilityInput({ supportedTransportProfiles: ["werift-fallback-v1"] }),
  );
  assert.equal(
    negotiateP2pCapabilities(primaryOnly, fallbackOnly, now).reason,
    "no_common_transport_profile",
  );
  assert.equal(negotiateP2pCapabilities(local, remote, local.expiresAt).reason, "expired");
  const otherDevice = parseCapabilityReport(capabilityInput({ deviceId: "device.fixture-2" }));
  assert.equal(negotiateP2pCapabilities(local, otherDevice, now).reason, "identity_mismatch");
});

test("identity proofs bind the final digest, nonce and Noise IK domain", () => {
  const binding = makeBinding();
  const ticket = makeTicket();
  const report = parseIdentityReport(identityInput(binding.p2pBindingDigest));
  verifyIdentityReport(report, ticket, binding, 1_800_000_004_000);
  const wrong = parseIdentityReport(identityInput(DIGEST_C));
  expectCode(
    () => verifyIdentityReport(wrong, ticket, binding, 1_800_000_004_000),
    "digest_mismatch",
  );
  expectCode(
    () => verifyIdentityReport(report, ticket, binding, report.expiresAt),
    "expired",
  );
  expectCode(
    () =>
      parseIdentityReport(
        identityInput(binding.p2pBindingDigest, {
          authenticationProof: {
            ...(identityInput(binding.p2pBindingDigest).authenticationProof as object),
            cipherSuite: "Noise_XX",
          },
        }),
      ),
    "unsupported_version",
  );
  expectCode(
    () => parseIdentityReport(identityInput(binding.p2pBindingDigest, { token: "x" })),
    "sensitive_field",
  );
});

test("quality policy drives acceptance; p95, failure ratio, sample count and comparability fail closed", () => {
  const policy = makeQualityPolicy();
  const relay = makeQualityReport("relay");
  const direct = makeQualityReport("direct");
  const accepted = evaluateQualityPair(policy, relay, direct);
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.reason, "accepted");
  assert.equal(accepted.rttImprovementBps, 3_000);
  assert.equal(accepted.throughputGainBps, 5_000);

  assert.equal(
    evaluateQualityPair(policy, relay, makeQualityReport("direct", { rttP95Micros: 18_000 })).reason,
    "p95_regression",
  );
  assert.equal(
    evaluateQualityPair(policy, relay, makeQualityReport("direct", { failedSamples: 10 })).reason,
    "failure_ratio_exceeded",
  );
  assert.equal(
    evaluateQualityPair(policy, relay, makeQualityReport("direct", { validSamples: 39 })).reason,
    "insufficient_samples",
  );
  assert.equal(
    evaluateQualityPair(policy, relay, makeQualityReport("direct", { completeWindow: false })).reason,
    "window_incomplete",
  );
  assert.equal(
    evaluateQualityPair(
      policy,
      relay,
      makeQualityReport("direct", { comparedNetworkStateDigest: DIGEST_B }),
    ).reason,
    "network_mismatch",
  );
  assert.equal(
    evaluateQualityPair(policy, relay, makeQualityReport("direct", { policyRevision: 5 })).reason,
    "policy_mismatch",
  );
  assert.equal(
    evaluateQualityPair(
      policy,
      relay,
      makeQualityReport("direct", {
        rttP50Micros: 9_900,
        rttP95Micros: 16_000,
        throughputBytesPerSecond: 2_010_000,
      }),
    ).reason,
    "not_improved",
  );
  expectCode(
    () => parseQualityPolicy({ ...policy, consecutivePassWindows: 2 }),
    "out_of_range",
  );
  expectCode(
    () => parseQualityPolicy({ ...policy, retryCooldownMs: 29_999 }),
    "out_of_range",
  );
  expectCode(
    () => parseQualityReport({ ...makeQualityReport("relay"), prompt: "forbidden" }),
    "sensitive_field",
  );
});

test("leases enforce 60-second renewal windows and the 8-hour absolute cap", () => {
  const binding = makeBinding();
  const ticket = makeTicket();
  const lease = parseLeaseReport(leaseInput());
  verifyLeaseReport(lease, ticket, binding, 1_800_000_004_000);
  expectCode(
    () => parseLeaseReport(leaseInput({ expiresAt: 1_800_000_064_000 })),
    "out_of_range",
  );
  expectCode(
    () =>
      parseLeaseReport(
        leaseInput({ absoluteExpiresAt: 1_800_000_001_000 + MAX_LEASE_MS + 1 }),
      ),
    "out_of_range",
  );
  expectCode(
    () => verifyLeaseReport(lease, ticket, binding, lease.expiresAt),
    "expired",
  );
  expectCode(
    () =>
      verifyLeaseReport(
        parseLeaseReport(leaseInput({ killGeneration: 2 })),
        ticket,
        binding,
        1_800_000_004_000,
      ),
    "digest_mismatch",
  );
});

test("candidate availability, authentication, quality and switch permission remain separate stages", () => {
  const candidateOnly = parseP2pSessionSnapshot(
    snapshotInput({
      iceState: "checking",
      authState: "not_started",
      qualityState: "not_started",
      switchState: "blocked",
      effectivePath: "relay",
      evidence: { ...ALL_EVIDENCE, finalBindingVerified: false, qualityPolicyAccepted: false },
    }),
  );
  assert.deepEqual(deriveP2pStages(candidateOnly), {
    candidateAvailable: true,
    iceConnected: false,
    authenticated: false,
    qualityAccepted: false,
    switchAllowed: false,
    directEffective: false,
  });
  expectCode(() => assertSwitchAllowed(candidateOnly), "quality_not_accepted");

  const iceOnly = parseP2pSessionSnapshot(
    snapshotInput({
      authState: "handshaking",
      qualityState: "not_started",
      switchState: "blocked",
      effectivePath: "relay",
      evidence: { ...ALL_EVIDENCE, finalBindingVerified: false, qualityPolicyAccepted: false },
    }),
  );
  assert.equal(deriveP2pStages(iceOnly).iceConnected, true);
  assert.equal(deriveP2pStages(iceOnly).authenticated, false);

  const unverifiedAuth = parseP2pSessionSnapshot(
    snapshotInput({
      qualityState: "not_started",
      switchState: "blocked",
      effectivePath: "relay",
      evidence: { ...ALL_EVIDENCE, finalBindingVerified: false, qualityPolicyAccepted: false },
    }),
  );
  assert.equal(deriveP2pStages(unverifiedAuth).authenticated, false);
  assert.equal(deriveP2pStages(unverifiedAuth).qualityAccepted, false);

  const qualityUnaccepted = parseP2pSessionSnapshot(
    snapshotInput({
      switchState: "blocked",
      effectivePath: "relay",
      evidence: { ...ALL_EVIDENCE, qualityPolicyAccepted: false },
    }),
  );
  assert.equal(deriveP2pStages(qualityUnaccepted).authenticated, true);
  assert.equal(deriveP2pStages(qualityUnaccepted).qualityAccepted, false);
  assert.equal(deriveP2pStages(qualityUnaccepted).switchAllowed, false);

  const blockedSwitch = parseP2pSessionSnapshot(
    snapshotInput({
      switchState: "blocked",
      effectivePath: "relay",
      evidence: { ...ALL_EVIDENCE, noInFlightWrites: false },
    }),
  );
  assert.equal(deriveP2pStages(blockedSwitch).qualityAccepted, true);
  assert.equal(deriveP2pStages(blockedSwitch).switchAllowed, false);
  expectCode(() => assertSwitchAllowed(blockedSwitch), "switch_blocked");

  for (const key of [
    "routeGenerationCurrent",
    "leaseValid",
    "policyCurrent",
    "relayHealthy",
    "noInFlightWrites",
    "noOutcomeUnknownWrites",
    "newConnectionEpochPrepared",
  ] as const) {
    const blocked = parseP2pSessionSnapshot(
      snapshotInput({ evidence: { ...ALL_EVIDENCE, [key]: false } }),
    );
    assert.equal(deriveP2pStages(blocked).qualityAccepted, true, key);
    assert.equal(deriveP2pStages(blocked).switchAllowed, false, key);
    expectCode(() => assertSwitchAllowed(blocked), "switch_blocked");
  }

  const allowed = parseP2pSessionSnapshot(snapshotInput());
  assert.equal(assertSwitchAllowed(allowed).switchAllowed, true);
  const committed = parseP2pSessionSnapshot(
    snapshotInput({ switchState: "committed", effectivePath: "direct" }),
  );
  assert.equal(deriveP2pStages(committed).directEffective, true);
  const rolledBack = parseP2pSessionSnapshot(
    snapshotInput({ switchState: "rolled_back", effectivePath: "relay" }),
  );
  assert.equal(deriveP2pStages(rolledBack).directEffective, false);

  expectCode(
    () =>
      parseP2pSessionSnapshot(
        snapshotInput({ switchState: "preparing", effectivePath: "direct" }),
      ),
    "protocol_invariant",
  );
  expectCode(
    () =>
      parseP2pSessionSnapshot(
        snapshotInput({ iceState: "checking", authState: "authenticated" }),
      ),
    "protocol_invariant",
  );
});
