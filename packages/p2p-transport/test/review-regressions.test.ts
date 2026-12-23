import assert from "node:assert/strict";
import test from "node:test";
import {
  P2pContractError,
  PRIMARY_TRANSPORT_PROFILE,
  assertSwitchAllowed,
  createP2pBindingMaterial,
  createSignalingPhaseBindingMaterial,
  deriveCommitTokenDigest,
  deriveP2pStages,
  parseAnswerDescription,
  parseCandidateEnvelope,
  parseCandidateTicket,
  parseOfferDescription,
  parseP2pSessionSnapshot,
  parseSignalingEnvelope,
  parseTransportProfile,
  verifyCandidateEnvelope,
  verifySignalingEnvelope,
} from "../src/index.js";
import type {
  CandidateDescriptor,
  P2pBindingMaterial,
  P2pSessionSnapshot,
  SignalingPhaseBindingMaterial,
  P2pStageEvidence,
  SignalingEnvelope,
} from "../src/index.js";
import {
  DIGEST_A,
  DIGEST_C,
  SESSION_ID,
  makeAnswer,
  makeAnswerEnvelopeInput,
  makeBinding,
  makeCandidate,
  makeCandidateBatchEnvelope,
  makeCandidateInput,
  makeOffer,
  makeOfferEnvelopeInput,
  makeOfferInput,
  makeAnswerInput,
  makePhaseBinding,
  makeTicket,
  makeTicketInput,
  sha256,
} from "./fixtures.js";

function expectCode(callback: () => unknown, code: P2pContractError["code"]): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof P2pContractError);
    assert.equal(error.code, code);
    return true;
  });
}

const NOW = 1_800_000_004_000;
const GATHER_BOTH = {
  gatherHost: true,
  gatherSrflx: true,
  gatherRelay: false,
  trickle: true,
  maxCandidatesPerEnd: 32,
} as const;
const GATHER_HOST_ONLY = { ...GATHER_BOTH, gatherSrflx: false } as const;

const EMPTY_EVIDENCE: P2pStageEvidence = {
  finalBindingVerified: false,
  qualityPolicyAccepted: false,
  routeGenerationCurrent: false,
  leaseValid: false,
  policyCurrent: false,
  relayHealthy: false,
  noInFlightWrites: false,
  noOutcomeUnknownWrites: false,
  newConnectionEpochPrepared: false,
};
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

function confirmInput(
  binding = makeBinding(),
  commitTokenDigest = DIGEST_C,
): Record<string, unknown> {
  return {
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
    commitTokenDigest,
  };
}

function terminalEnvelopeInput(
  type: "end-of-candidates" | "close",
  binding: P2pBindingMaterial | SignalingPhaseBindingMaterial = makeBinding(),
  includeFinal = true,
): Record<string, unknown> {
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
    ...(includeFinal && binding.stage === "final"
      ? { p2pBindingDigest: binding.p2pBindingDigest }
      : {}),
    ...(type === "end-of-candidates"
      ? { candidateCount: 1 }
      : { reason: "normal" }),
  };
}

function snapshotInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    p2pSessionId: SESSION_ID,
    routeGeneration: 42,
    sessionScopeDigest: DIGEST_A,
    signalingBindingDigest: "02".repeat(32),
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

test("confirm verification requires an explicit write-fence generation or commit digest", () => {
  const binding = makeBinding();
  const ticket = makeTicket();
  const commitDigest = deriveCommitTokenDigest(
    {
      p2pSessionId: SESSION_ID,
      connectionEpoch: 3,
      routeGeneration: ticket.routeGeneration,
      p2pBindingDigest: binding.p2pBindingDigest,
      writeFenceGeneration: 7,
    },
    sha256,
  );
  const confirm = parseSignalingEnvelope(confirmInput(binding, commitDigest));

  expectCode(
    () => verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW),
    "missing_field",
  );
  verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, { writeFenceGeneration: 7 });
  verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, {
    expectedCommitTokenDigest: commitDigest,
  });
  expectCode(
    () =>
      verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, {
        expectedCommitTokenDigest: DIGEST_A,
      }),
    "digest_mismatch",
  );
  expectCode(
    () =>
      verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, {
        writeFenceGeneration: 7,
        expectedCommitTokenDigest: DIGEST_A,
      }),
    "digest_mismatch",
  );
  expectCode(
    () =>
      verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, {
        expectedCommitTokenDigest: "not-a-digest",
      }),
    "invalid_format",
  );
  expectCode(
    () =>
      parseSignalingEnvelope(confirmInput(binding, "not-a-digest")),
    "invalid_format",
  );
  expectCode(
    () =>
      verifySignalingEnvelope(confirm, makePhaseBinding(), ticket, sha256, NOW, {
        writeFenceGeneration: 7,
      }),
    "digest_mismatch",
  );
  expectCode(
    () =>
      verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, {
        writeFenceGeneration: -1,
      }),
    "out_of_range",
  );
  expectCode(
    () =>
      verifySignalingEnvelope(confirm, binding, ticket, sha256, NOW, {
        writeFenceGeneration: 8,
      }),
    "digest_mismatch",
  );
});

test("finalized binding material rejects candidate/terminal envelopes without the final digest", () => {
  const binding = makeBinding();
  const phase = makePhaseBinding();
  const ticket = makeTicket();

  const fullCandidateInput = makeCandidateInput(binding);
  delete fullCandidateInput.p2pBindingDigest;
  const missingFinalCandidate = parseCandidateEnvelope(fullCandidateInput);
  expectCode(
    () => verifyCandidateEnvelope(missingFinalCandidate, binding, ticket, sha256),
    "missing_field",
  );
  const validPhaseCandidate = parseCandidateEnvelope(makeCandidateInput(phase));
  verifyCandidateEnvelope(validPhaseCandidate, phase, ticket, sha256);

  const phaseCandidateWithFinal = makeCandidate(binding);
  expectCode(
    () => verifyCandidateEnvelope(phaseCandidateWithFinal, phase, ticket, sha256),
    "protocol_invariant",
  );
  expectCode(
    () =>
      parseSignalingEnvelope({
        ...makeCandidateBatchEnvelope(binding),
        candidates: [makeCandidateInput(phase)],
      }),
    "digest_mismatch",
  );

  const parsedBatchWithoutFinal = parseSignalingEnvelope({
    v: 1,
    type: "candidate-batch",
    p2pSessionId: SESSION_ID,
    senderRole: "mobile",
    seq: 2,
    nonce: "33".repeat(32),
    sentAt: 1_800_000_003_000,
    expiresAt: 1_800_000_012_000,
    sessionScopeDigest: phase.sessionScopeDigest,
    signalingBindingDigest: phase.signalingBindingDigest,
    candidates: [makeCandidateInput(phase)],
  });
  expectCode(
    () => verifySignalingEnvelope(parsedBatchWithoutFinal, binding, ticket, sha256, NOW),
    "missing_field",
  );

  for (const type of ["end-of-candidates", "close"] as const) {
    const fullTerminal = parseSignalingEnvelope(terminalEnvelopeInput(type, binding));
    verifySignalingEnvelope(fullTerminal, binding, ticket, sha256, NOW);
    const missingTerminal = parseSignalingEnvelope(
      terminalEnvelopeInput(type, binding, false),
    );
    expectCode(
      () => verifySignalingEnvelope(missingTerminal, binding, ticket, sha256, NOW),
      "missing_field",
    );
    const phaseTerminal = parseSignalingEnvelope(
      terminalEnvelopeInput(type, phase, false),
    );
    verifySignalingEnvelope(phaseTerminal, phase, ticket, sha256, NOW);
    expectCode(
      () => verifySignalingEnvelope(fullTerminal, phase, ticket, sha256, NOW),
      "protocol_invariant",
    );
  }

  const phaseBatch = makeCandidateBatchEnvelope(phase);
  verifySignalingEnvelope(phaseBatch, phase, ticket, sha256, NOW);
  expectCode(
    () => verifySignalingEnvelope(phaseBatch, binding, ticket, sha256, NOW),
    "missing_field",
  );
});

test("Relay-first session state requires effectivePath=relay for attempts and switching", () => {
  const initialNoneInput = snapshotInput({
    candidateState: "not_requested",
    iceState: "not_started",
    authState: "not_started",
    qualityState: "not_started",
    switchState: "blocked",
    effectivePath: "none",
    evidence: EMPTY_EVIDENCE,
  });
  delete initialNoneInput.signalingBindingDigest;
  delete initialNoneInput.p2pBindingDigest;
  const initialNone = parseP2pSessionSnapshot(initialNoneInput);
  assert.deepEqual(deriveP2pStages(initialNone), {
    candidateAvailable: false,
    iceConnected: false,
    authenticated: false,
    qualityAccepted: false,
    switchAllowed: false,
    directEffective: false,
  });

  const callerRelayHealthy = snapshotInput({
    candidateState: "not_requested",
    iceState: "not_started",
    authState: "not_started",
    qualityState: "not_started",
    switchState: "blocked",
    effectivePath: "none",
    evidence: { ...EMPTY_EVIDENCE, relayHealthy: true },
  });
  delete callerRelayHealthy.signalingBindingDigest;
  delete callerRelayHealthy.p2pBindingDigest;
  expectCode(
    () => parseP2pSessionSnapshot(callerRelayHealthy),
    "protocol_invariant",
  );

  expectCode(
    () =>
      parseP2pSessionSnapshot(
        snapshotInput({
          candidateState: "gathering",
          iceState: "not_started",
          authState: "not_started",
          qualityState: "not_started",
          switchState: "blocked",
          effectivePath: "none",
          evidence: EMPTY_EVIDENCE,
        }),
      ),
    "protocol_invariant",
  );
  expectCode(
    () =>
      parseP2pSessionSnapshot(
        snapshotInput({
          switchState: "preparing",
          effectivePath: "none",
        }),
      ),
    "protocol_invariant",
  );
  expectCode(
    () =>
      parseP2pSessionSnapshot(
        snapshotInput({
          switchState: "preparing",
          effectivePath: "direct",
        }),
      ),
    "protocol_invariant",
  );

  const syntheticBypass = {
    ...initialNone,
    candidateState: "complete",
    iceState: "connected",
    authState: "authenticated",
    qualityState: "passed",
    switchState: "preparing",
    p2pBindingDigest: DIGEST_C,
    evidence: ALL_EVIDENCE,
  } as P2pSessionSnapshot;
  assert.deepEqual(deriveP2pStages(syntheticBypass), {
    candidateAvailable: false,
    iceConnected: false,
    authenticated: false,
    qualityAccepted: false,
    switchAllowed: false,
    directEffective: false,
  });

  const relayReady = parseP2pSessionSnapshot(snapshotInput());
  assert.equal(deriveP2pStages(relayReady).switchAllowed, true);
  assert.equal(assertSwitchAllowed(relayReady).switchAllowed, true);

  const direct = parseP2pSessionSnapshot(
    snapshotInput({ switchState: "committed", effectivePath: "direct" }),
  );
  const directStages = deriveP2pStages(direct);
  assert.equal(directStages.qualityAccepted, true);
  assert.equal(directStages.switchAllowed, false);
  assert.equal(directStages.directEffective, true);
  expectCode(() => assertSwitchAllowed(direct), "switch_blocked");
});

test("signed ICE/STUN policy rejects srflx without self-hosted STUN and mismatched gather policy", () => {
  expectCode(
    () =>
      parseCandidateTicket(
        makeTicketInput({
          candidatePolicy: GATHER_BOTH,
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
      ),
    "protocol_invariant",
  );

  const noneOnlyTicket = makeTicket({
    candidatePolicy: GATHER_HOST_ONLY,
    allowedIceProfiles: [
      {
        id: "p2p.ice-udp",
        transport: "udp",
        stunMode: "none",
        turnEnabled: false,
        publicStunEnabled: false,
      },
    ],
  });
  const noneOffer = makeOffer({ candidatePolicy: GATHER_HOST_ONLY });
  const nonePhase = createSignalingPhaseBindingMaterial(noneOnlyTicket, noneOffer, sha256);
  const srflxDescriptor: CandidateDescriptor = {
    foundation: "fixtureS",
    component: "rtp",
    transport: "udp",
    address: "198.51.100.20",
    port: 49_161,
    priority: 1_694_498_815,
    type: "srflx",
    relatedAddress: "192.0.2.10",
    relatedPort: 49_160,
  };
  const srflxOnNone = parseCandidateEnvelope(
    makeCandidateInput(nonePhase, { candidate: srflxDescriptor }),
  );
  expectCode(
    () => verifyCandidateEnvelope(srflxOnNone, nonePhase, noneOnlyTicket, sha256),
    "protocol_invariant",
  );

  const defaultBinding = makeBinding();
  const defaultTicket = makeTicket();
  const allowedSrflx = parseCandidateEnvelope(
    makeCandidateInput(defaultBinding, { candidate: srflxDescriptor }),
  );
  verifyCandidateEnvelope(allowedSrflx, defaultBinding, defaultTicket, sha256);

  const mismatchOffer = makeOffer({ candidatePolicy: GATHER_HOST_ONLY });
  const mismatchOfferMaterial = createSignalingPhaseBindingMaterial(
    defaultTicket,
    mismatchOffer,
    sha256,
  );
  const mismatchOfferEnvelope = parseSignalingEnvelope(
    makeOfferEnvelopeInput(mismatchOfferMaterial, {
      webrtcDescription: makeOfferInput({ candidatePolicy: GATHER_HOST_ONLY }),
    }),
  );
  expectCode(
    () =>
      verifySignalingEnvelope(
        mismatchOfferEnvelope,
        mismatchOfferMaterial,
        defaultTicket,
        sha256,
        NOW,
      ),
    "protocol_invariant",
  );

  const mismatchAnswer = parseAnswerDescription(
    makeAnswerInput({ candidatePolicy: GATHER_HOST_ONLY }),
  );
  const mismatchFullMaterial = createP2pBindingMaterial(
    defaultTicket,
    parseOfferDescription(makeOfferInput()),
    mismatchAnswer,
    parseTransportProfile(PRIMARY_TRANSPORT_PROFILE),
    sha256,
  );
  const mismatchAnswerEnvelope = parseSignalingEnvelope(
    makeAnswerEnvelopeInput(mismatchFullMaterial, {
      webrtcDescription: makeAnswerInput({ candidatePolicy: GATHER_HOST_ONLY }),
    }),
  );
  expectCode(
    () =>
      verifySignalingEnvelope(
        mismatchAnswerEnvelope,
        mismatchFullMaterial,
        defaultTicket,
        sha256,
        NOW,
      ),
    "protocol_invariant",
  );
});

test("sensitive-field exemptions are exact-path 32-byte hex only and reject extension bypasses", () => {
  expectCode(
    () =>
      parseCandidateTicket(
        makeTicketInput({ extensions: { "sovrel.tokendigest": DIGEST_A } }),
      ),
    "sensitive_field",
  );
  expectCode(
    () =>
      parseCandidateTicket(
        makeTicketInput({ extensions: { "sovrel.committokendigest": DIGEST_A } }),
      ),
    "sensitive_field",
  );
  expectCode(
    () =>
      parseCandidateEnvelope({
        ...makeCandidateInput(makeBinding()),
        commitTokenDigest: DIGEST_A,
      }),
    "sensitive_field",
  );
  expectCode(
    () =>
      parseSignalingEnvelope(
        makeOfferEnvelopeInput(makePhaseBinding(), {
          webrtcDescription: {
            ...makeOfferInput(),
            otherPassword: "fixtureCredential01",
          },
        }),
      ),
    "sensitive_field",
  );
  expectCode(
    () =>
      parseSignalingEnvelope(
        makeOfferEnvelopeInput(makePhaseBinding(), {
          webrtcDescription: makeOfferInput({ icePassword: "short" }),
        }),
      ),
    "invalid_format",
  );
  const validConfirm = parseSignalingEnvelope(confirmInput(makeBinding(), DIGEST_A));
  assert.equal(validConfirm.type, "confirm");
});
