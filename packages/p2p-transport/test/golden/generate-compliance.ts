import { writeFileSync } from "node:fs";
import {
  PRIMARY_TRANSPORT_PROFILE,
  deriveCommitTokenDigest,
} from "../../src/index.js";
import {
  SESSION_ID,
  makeAnswerEnvelopeInput,
  makeAnswerInput,
  makeBinding,
  makeCandidateBatchEnvelope,
  makeCandidateInput,
  makeOfferEnvelopeInput,
  makeOfferInput,
  makePhaseBinding,
  makeQualityPolicyInput,
  makeQualityReportInput,
  makeTicketInput,
  sha256,
} from "../fixtures.js";

const binding = makeBinding();
const phase = makePhaseBinding();
const DIGEST_A = "01".repeat(32);

function terminal(type: "end-of-candidates" | "close", includeFinal = true) {
  return {
    v: 1,
    type,
    p2pSessionId: SESSION_ID,
    senderRole: "mobile",
    seq: 2,
    nonce: "77".repeat(32),
    sentAt: 1_800_000_003_000,
    expiresAt: 1_800_000_012_000,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: binding.signalingBindingDigest,
    ...(includeFinal ? { p2pBindingDigest: binding.p2pBindingDigest } : {}),
    ...(type === "end-of-candidates"
      ? { candidateCount: 1 }
      : { reason: "normal" }),
  };
}

const commitDigest = deriveCommitTokenDigest(
  {
    p2pSessionId: SESSION_ID,
    connectionEpoch: 3,
    routeGeneration: 42,
    p2pBindingDigest: binding.p2pBindingDigest,
    writeFenceGeneration: 7,
  },
  sha256,
);

const confirm = {
  v: 1,
  type: "confirm",
  p2pSessionId: SESSION_ID,
  senderRole: "gateway",
  seq: 1,
  nonce: "55".repeat(32),
  sentAt: 1_800_000_004_000,
  expiresAt: 1_800_000_012_000,
  sessionScopeDigest: binding.sessionScopeDigest,
  signalingBindingDigest: binding.signalingBindingDigest,
  p2pBindingDigest: binding.p2pBindingDigest,
  connectionEpoch: 3,
  commitTokenDigest: commitDigest,
};

const lease = {
  v: 1,
  p2pSessionId: SESSION_ID,
  routeGeneration: 42,
  grantRevision: 12,
  p2pPolicyRevision: 4,
  killGeneration: 3,
  p2pBindingDigest: binding.p2pBindingDigest,
  sessionStartedAt: 1_800_000_001_000,
  issuedAt: 1_800_000_003_000,
  expiresAt: 1_800_000_063_000,
  absoluteExpiresAt: 1_800_000_001_000 + 8 * 60 * 60 * 1_000,
};

const allEvidence = {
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
const emptyEvidence = Object.fromEntries(
  Object.keys(allEvidence).map((key) => [key, false]),
);

const snapshot = {
  v: 1,
  p2pSessionId: SESSION_ID,
  routeGeneration: 42,
  sessionScopeDigest: phase.sessionScopeDigest,
  signalingBindingDigest: phase.signalingBindingDigest,
  p2pBindingDigest: binding.p2pBindingDigest,
  candidateState: "complete",
  iceState: "connected",
  authState: "authenticated",
  qualityState: "passed",
  switchState: "preparing",
  effectivePath: "relay",
  updatedAt: 1_800_000_005_000,
  evidence: allEvidence,
};

const base = {
  ticket: makeTicketInput(),
  offer: makeOfferInput(),
  answer: makeAnswerInput(),
  transportProfile: PRIMARY_TRANSPORT_PROFILE,
  offerEnvelope: makeOfferEnvelopeInput(binding),
  answerEnvelope: makeAnswerEnvelopeInput(binding),
  phaseCandidate: makeCandidateInput(phase),
  finalCandidate: makeCandidateInput(binding),
  phaseCandidateBatch: makeCandidateBatchEnvelope(phase),
  finalCandidateBatch: makeCandidateBatchEnvelope(binding),
  finalEndOfCandidates: terminal("end-of-candidates"),
  finalClose: terminal("close"),
  confirmEnvelope: confirm,
  leaseReport: lease,
  qualityPolicy: makeQualityPolicyInput(),
  relayQuality: makeQualityReportInput("relay"),
  directQuality: makeQualityReportInput("direct"),
  snapshotRelayPreparing: snapshot,
};

const derived = {
  stagePreAnswer: phase.stage,
  stageFinal: binding.stage,
  candidateTicketDigest: binding.candidateTicketDigest,
  sessionScopeDigest: binding.sessionScopeDigest,
  offerDigest: binding.offerDigest,
  signalingBindingDigest: binding.signalingBindingDigest,
  answerDigest: binding.answerDigest,
  transportProfileDigest: binding.transportProfileDigest,
  p2pBindingDigest: binding.p2pBindingDigest,
  commitTokenDigest: commitDigest,
};

const now = 1_800_000_004_000;

function verifySignaling(
  name: string,
  ref: string,
  material: "pre-answer" | "final",
  expected: Record<string, unknown>,
  options?: Record<string, unknown>,
  patch?: Record<string, unknown>,
) {
  return {
    name,
    operation: "verifySignalingEnvelope",
    input: { ref, ...(patch ? { patch } : {}) },
    context: {
      material,
      now,
      ...(options ? { options } : {}),
    },
    expected,
  };
}

function verifyCandidate(
  name: string,
  ref: string,
  material: "pre-answer" | "final",
  expected: Record<string, unknown>,
  patch?: Record<string, unknown>,
) {
  return {
    name,
    operation: "verifyCandidateEnvelope",
    input: { ref, ...(patch ? { patch } : {}) },
    context: { material },
    expected,
  };
}

function parseCase(
  name: string,
  operation: string,
  ref: string,
  expected: Record<string, unknown>,
  patch?: Record<string, unknown>,
) {
  return {
    name,
    operation,
    input: { ref, ...(patch ? { patch } : {}) },
    expected,
  };
}

function stageFlags(
  candidateAvailable: boolean,
  iceConnected: boolean,
  authenticated: boolean,
  qualityAccepted: boolean,
  switchAllowed: boolean,
  directEffective: boolean,
) {
  return {
    candidateAvailable,
    iceConnected,
    authenticated,
    qualityAccepted,
    switchAllowed,
    directEffective,
  };
}

function deriveCase(
  name: string,
  expected: Record<string, unknown>,
  patch?: Record<string, unknown>,
  raw = false,
) {
  return {
    name,
    operation: "deriveP2pStages",
    input: {
      ref: "base.snapshotRelayPreparing",
      ...(patch ? { patch } : {}),
    },
    context: { raw },
    expected,
  };
}

const cases = [
  verifySignaling("offerAcceptedPreAnswer", "base.offerEnvelope", "pre-answer", { ok: true }),
  verifySignaling("answerAcceptedFinal", "base.answerEnvelope", "final", { ok: true }),
  verifySignaling("answerBeforeFinalMaterialRejected", "base.answerEnvelope", "pre-answer", {
    ok: false,
    code: "digest_mismatch",
  }),
  parseCase("offerRoleSwapRejected", "parseSignalingEnvelope", "base.offerEnvelope", {
    ok: false,
    code: "role_mismatch",
  }, { senderRole: "gateway" }),
  parseCase("answerRoleSwapRejected", "parseSignalingEnvelope", "base.answerEnvelope", {
    ok: false,
    code: "role_mismatch",
  }, { senderRole: "mobile" }),
  verifySignaling("offerTamperRejected", "base.offerEnvelope", "pre-answer", {
    ok: false,
    code: "digest_mismatch",
  }, undefined, { webrtcDescription: { sdp: "tampered" } }),
  verifyCandidate("phaseCandidateAccepted", "base.phaseCandidate", "pre-answer", { ok: true }),
  verifyCandidate("finalCandidateAccepted", "base.finalCandidate", "final", { ok: true }),
  verifyCandidate("finalCandidateMissingFinalRejected", "base.phaseCandidate", "final", {
    ok: false,
    code: "missing_field",
  }),
  verifyCandidate("phaseCandidateWithFinalRejected", "base.finalCandidate", "pre-answer", {
    ok: false,
    code: "protocol_invariant",
  }),
  verifyCandidate("candidateTamperRejected", "base.finalCandidate", "final", {
    ok: false,
    code: "digest_mismatch",
  }, { candidate: { address: "192.0.2.99" } }),
  verifySignaling("phaseCandidateBatchAccepted", "base.phaseCandidateBatch", "pre-answer", { ok: true }),
  verifySignaling("finalCandidateBatchAccepted", "base.finalCandidateBatch", "final", { ok: true }),
  verifySignaling("finalCandidateBatchMissingFinalRejected", "base.phaseCandidateBatch", "final", {
    ok: false,
    code: "missing_field",
  }),
  verifySignaling("phaseCandidateBatchWithFinalRejected", "base.finalCandidateBatch", "pre-answer", {
    ok: false,
    code: "protocol_invariant",
  }),
  verifySignaling("phaseEndOfCandidatesAccepted", "base.finalEndOfCandidates", "pre-answer", {
    ok: true,
  }, undefined, { p2pBindingDigest: null }),
  verifySignaling("finalEndOfCandidatesAccepted", "base.finalEndOfCandidates", "final", { ok: true }),
  verifySignaling("finalEndOfCandidatesMissingFinalRejected", "base.finalEndOfCandidates", "final", {
    ok: false,
    code: "missing_field",
  }, undefined, { p2pBindingDigest: null }),
  verifySignaling("phaseEndOfCandidatesWithFinalRejected", "base.finalEndOfCandidates", "pre-answer", {
    ok: false,
    code: "protocol_invariant",
  }),
  verifySignaling("phaseCloseAccepted", "base.finalClose", "pre-answer", {
    ok: true,
  }, undefined, { p2pBindingDigest: null }),
  verifySignaling("finalCloseAccepted", "base.finalClose", "final", { ok: true }),
  verifySignaling("finalCloseMissingFinalRejected", "base.finalClose", "final", {
    ok: false,
    code: "missing_field",
  }, undefined, { p2pBindingDigest: null }),
  verifySignaling("phaseCloseWithFinalRejected", "base.finalClose", "pre-answer", {
    ok: false,
    code: "protocol_invariant",
  }),
  {
    name: "identicalDuplicateIsIdempotent",
    operation: "classifySignalingReplay",
    input: { ref: "base.offerEnvelope" },
    input2: { ref: "base.offerEnvelope" },
    expected: { ok: true, result: "idempotent" },
  },
  {
    name: "sameSeqDifferentNonceConflicts",
    operation: "classifySignalingReplay",
    input: { ref: "base.offerEnvelope" },
    input2: { ref: "base.offerEnvelope", patch: { nonce: "99".repeat(32) } },
    expected: { ok: false, code: "replay_conflict" },
  },
  {
    name: "sameNonceNextSeqRejected",
    operation: "classifySignalingReplay",
    input: { ref: "base.finalCandidateBatch" },
    input2: { ref: "base.finalCandidateBatch", patch: { seq: 3 } },
    expected: { ok: false, code: "nonce_reuse" },
  },
  {
    name: "crossRoleNonceReplayRejected",
    operation: "classifySignalingReplay",
    input: { ref: "base.offerEnvelope" },
    input2: { ref: "base.answerEnvelope", patch: { nonce: "11".repeat(32) } },
    expected: { ok: false, code: "replay_conflict" },
  },
  {
    name: "nextSequenceAccepted",
    operation: "assertNextSignalingSequence",
    input: { ref: "base.finalCandidateBatch" },
    context: { previousSeq: 1 },
    expected: { ok: true },
  },
  {
    name: "sequenceGapRejected",
    operation: "assertNextSignalingSequence",
    input: { ref: "base.finalCandidateBatch", patch: { seq: 4 } },
    context: { previousSeq: 1 },
    expected: { ok: false, code: "sequence_out_of_order" },
  },
  verifySignaling("confirmWithWriteFenceAccepted", "base.confirmEnvelope", "final", {
    ok: true,
  }, { writeFenceGeneration: 7 }),
  verifySignaling("confirmWithExpectedDigestAccepted", "base.confirmEnvelope", "final", {
    ok: true,
  }, { expectedCommitTokenDigest: commitDigest }),
  verifySignaling("confirmWithoutExpectationRejected", "base.confirmEnvelope", "final", {
    ok: false,
    code: "missing_field",
  }, {}),
  verifySignaling("confirmWrongExpectedDigestRejected", "base.confirmEnvelope", "final", {
    ok: false,
    code: "digest_mismatch",
  }, { expectedCommitTokenDigest: DIGEST_A }),
  verifySignaling("confirmDisagreeingExpectationsRejected", "base.confirmEnvelope", "final", {
    ok: false,
    code: "digest_mismatch",
  }, { writeFenceGeneration: 7, expectedCommitTokenDigest: DIGEST_A }),
  parseCase("confirmInvalidDigestFormatRejected", "parseSignalingEnvelope", "base.confirmEnvelope", {
    ok: false,
    code: "invalid_format",
  }, { commitTokenDigest: "secret" }),
  parseCase("confirmExtensionBypassRejected", "parseSignalingEnvelope", "base.confirmEnvelope", {
    ok: false,
    code: "sensitive_field",
  }, { extensions: { "sovrel.committokendigest": DIGEST_A } }),
  {
    name: "leaseAccepted",
    operation: "verifyLeaseReport",
    input: { ref: "base.leaseReport" },
    context: { now: 1_800_000_004_000 },
    expected: { ok: true },
  },
  {
    name: "leaseExpiredRejected",
    operation: "verifyLeaseReport",
    input: { ref: "base.leaseReport" },
    context: { now: 1_800_000_063_000 },
    expected: { ok: false, code: "expired" },
  },
  {
    name: "leaseKillGenerationMismatchRejected",
    operation: "verifyLeaseReport",
    input: { ref: "base.leaseReport", patch: { killGeneration: 2 } },
    context: { now: 1_800_000_004_000 },
    expected: { ok: false, code: "digest_mismatch" },
  },
  parseCase("leaseOver60SecondsRejected", "parseLeaseReport", "base.leaseReport", {
    ok: false,
    code: "out_of_range",
  }, { expiresAt: 1_800_000_064_000 }),
  parseCase("leaseAbsoluteCapExceededRejected", "parseLeaseReport", "base.leaseReport", {
    ok: false,
    code: "out_of_range",
  }, { absoluteExpiresAt: 1_800_028_801_001 }),
  {
    name: "qualityAccepted",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: { ref: "base.directQuality" },
    },
    expected: {
      ok: true,
      result: {
        accepted: true,
        reason: "accepted",
        rttImprovementBps: 3_000,
        throughputGainBps: 5_000,
        p95RegressionBps: 0,
        relayFailureRatioBps: 384,
        directFailureRatioBps: 196,
      },
    },
  },
  {
    name: "qualityP95RegressionRejected",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: { ref: "base.directQuality", patch: { rttP95Micros: 18_000 } },
    },
    expected: {
      ok: true,
      result: {
        accepted: false,
        reason: "p95_regression",
        rttImprovementBps: 3_000,
        throughputGainBps: 5_000,
        p95RegressionBps: 1_250,
        relayFailureRatioBps: 384,
        directFailureRatioBps: 196,
      },
    },
  },
  {
    name: "qualityFailureRatioRejected",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: { ref: "base.directQuality", patch: { failedSamples: 10 } },
    },
    expected: {
      ok: true,
      result: {
        accepted: false,
        reason: "failure_ratio_exceeded",
        rttImprovementBps: 3_000,
        throughputGainBps: 5_000,
        p95RegressionBps: 0,
        relayFailureRatioBps: 384,
        directFailureRatioBps: 1_666,
      },
    },
  },
  {
    name: "qualityNotImprovedRejected",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: {
        ref: "base.directQuality",
        patch: {
          rttP50Micros: 9_900,
          rttP95Micros: 16_000,
          throughputBytesPerSecond: 2_010_000,
        },
      },
    },
    expected: {
      ok: true,
      result: {
        accepted: false,
        reason: "not_improved",
        rttImprovementBps: 100,
        throughputGainBps: 50,
        p95RegressionBps: 0,
        relayFailureRatioBps: 384,
        directFailureRatioBps: 196,
      },
    },
  },
  {
    name: "qualityInsufficientSamplesRejected",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: { ref: "base.directQuality", patch: { validSamples: 39 } },
    },
    expected: {
      ok: true,
      result: {
        accepted: false,
        reason: "insufficient_samples",
        rttImprovementBps: 0,
        throughputGainBps: 0,
        p95RegressionBps: 0,
        relayFailureRatioBps: 0,
        directFailureRatioBps: 0,
      },
    },
  },
  {
    name: "qualityNetworkMismatchRejected",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: {
        ref: "base.directQuality",
        patch: { comparedNetworkStateDigest: "02".repeat(32) },
      },
    },
    expected: {
      ok: true,
      result: {
        accepted: false,
        reason: "network_mismatch",
        rttImprovementBps: 0,
        throughputGainBps: 0,
        p95RegressionBps: 0,
        relayFailureRatioBps: 0,
        directFailureRatioBps: 0,
      },
    },
  },
  {
    name: "qualityPolicyMismatchRejected",
    operation: "evaluateQualityPair",
    input: {
      policy: { ref: "base.qualityPolicy" },
      relay: { ref: "base.relayQuality" },
      direct: { ref: "base.directQuality", patch: { policyRevision: 5 } },
    },
    expected: {
      ok: true,
      result: {
        accepted: false,
        reason: "policy_mismatch",
        rttImprovementBps: 0,
        throughputGainBps: 0,
        p95RegressionBps: 0,
        relayFailureRatioBps: 0,
        directFailureRatioBps: 0,
      },
    },
  },
  deriveCase("candidateAvailableOnly", {
    ok: true,
    result: stageFlags(true, false, false, false, false, false),
  }, {
    iceState: "checking",
    authState: "not_started",
    qualityState: "not_started",
    switchState: "blocked",
    evidence: { finalBindingVerified: false, qualityPolicyAccepted: false },
  }),
  deriveCase("iceConnectedNotAuthenticated", {
    ok: true,
    result: stageFlags(true, true, false, false, false, false),
  }, {
    authState: "handshaking",
    qualityState: "not_started",
    switchState: "blocked",
    evidence: { finalBindingVerified: false, qualityPolicyAccepted: false },
  }),
  deriveCase("authenticatedNotQualityAccepted", {
    ok: true,
    result: stageFlags(true, true, true, false, false, false),
  }, {
    qualityState: "not_started",
    switchState: "blocked",
    evidence: { qualityPolicyAccepted: false },
  }),
  deriveCase("qualityAcceptedButWriteFenceBlocksSwitch", {
    ok: true,
    result: stageFlags(true, true, true, true, false, false),
  }, {
    switchState: "blocked",
    evidence: { noInFlightWrites: false },
  }),
  deriveCase("relayPreparingSwitchAllowed", {
    ok: true,
    result: stageFlags(true, true, true, true, true, false),
  }),
  deriveCase("directCommittedEffective", {
    ok: true,
    result: stageFlags(true, true, true, true, false, true),
  }, { switchState: "committed", effectivePath: "direct" }),
  deriveCase("effectivePathNoneRelayHealthyCannotEnableSwitch", {
    ok: true,
    result: stageFlags(false, false, false, false, false, false),
  }, { effectivePath: "none" }, true),
  parseCase("effectivePathNoneRelayHealthySnapshotRejected", "parseP2pSessionSnapshot", "base.snapshotRelayPreparing", {
    ok: false,
    code: "protocol_invariant",
  }, { effectivePath: "none" }),
  parseCase("attemptWithoutRelayRejected", "parseP2pSessionSnapshot", "base.snapshotRelayPreparing", {
    ok: false,
    code: "protocol_invariant",
  }, { effectivePath: "none" }),
  parseCase("preparingWithDirectEffectivePathRejected", "parseP2pSessionSnapshot", "base.snapshotRelayPreparing", {
    ok: false,
    code: "protocol_invariant",
  }, { effectivePath: "direct" }),
  parseCase("authenticationBeforeIceConnectedRejected", "parseP2pSessionSnapshot", "base.snapshotRelayPreparing", {
    ok: false,
    code: "protocol_invariant",
  }, {
    iceState: "checking",
    authState: "authenticated",
    qualityState: "not_started",
    switchState: "blocked",
  }),
  parseCase("effectivePathNoneInitialAccepted", "parseP2pSessionSnapshot", "base.snapshotRelayPreparing", {
    ok: true,
  }, {
    candidateState: "not_requested",
    iceState: "not_started",
    authState: "not_started",
    qualityState: "not_started",
    switchState: "blocked",
    effectivePath: "none",
    evidence: emptyEvidence,
    signalingBindingDigest: null,
    p2pBindingDigest: null,
  }),
  {
    name: "assertSwitchAllowedRelayAccepted",
    operation: "assertSwitchAllowed",
    input: { ref: "base.snapshotRelayPreparing" },
    expected: {
      ok: true,
      result: stageFlags(true, true, true, true, true, false),
    },
  },
  {
    name: "assertSwitchAllowedDirectRejected",
    operation: "assertSwitchAllowed",
    input: {
      ref: "base.snapshotRelayPreparing",
      patch: { switchState: "committed", effectivePath: "direct" },
    },
    expected: { ok: false, code: "switch_blocked" },
  },
  parseCase("noneOnlyTicketRejectsSrflxGatherPolicy", "parseCandidateTicket", "base.ticket", {
    ok: false,
    code: "protocol_invariant",
  }, {
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx: true,
      gatherRelay: false,
      trickle: true,
      maxCandidatesPerEnd: 32,
    },
    allowedIceProfiles: [
      {
        id: "p2p.ice-udp",
        transport: "udp",
        stunMode: "none",
        turnEnabled: false,
        publicStunEnabled: false,
      },
    ],
  }),
];

const output = {
  version: "p2p-compliance-golden-v1",
  patchSemantics:
    "RFC 7386 merge patch: objects merge recursively, null deletes, arrays replace",
  derived,
  base,
  cases,
};

writeFileSync(
  new URL("./p2p-compliance-v1.json", import.meta.url),
  `${JSON.stringify(output, null, 2)}\n`,
  "utf8",
);
