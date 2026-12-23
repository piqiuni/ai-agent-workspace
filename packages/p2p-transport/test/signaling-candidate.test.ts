import assert from "node:assert/strict";
import test from "node:test";
import {
  P2pContractError,
  assertNextSignalingSequence,
  assertSignalingQuota,
  canonicalSignalingEnvelopeBytes,
  classifySignalingReplay,
  deriveCommitTokenDigest,
  parseCandidateEnvelope,
  parseCandidateTicket,
  parseSignalingEnvelope,
  parseStrictJson,
  redactCandidateEnvelope,
  redactSignalingEnvelope,
  verifyCandidateEnvelope,
  verifySignalingEnvelope,
} from "../src/index.js";
import {
  DIGEST_C,
  NONCE_A,
  NONCE_B,
  SESSION_ID,
  makeAnswerEnvelopeInput,
  makeCandidate,
  makeCandidateBatchEnvelope,
  makeCandidateInput,
  makeOfferEnvelopeInput,
  makePhaseBinding,
  makeTicket,
  makeTicketInput,
  makeBinding,
  sha256,
} from "./fixtures.js";

function expectCode(callback: () => unknown, code: P2pContractError["code"]): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof P2pContractError);
    assert.equal(error.code, code);
    return true;
  });
}

test("strict JSON and contract parsers reject malformed, unknown, versioned and secret input", () => {
  expectCode(() => parseStrictJson('{"v":1,"v":2}'), "duplicate_key");
  expectCode(() => parseStrictJson("\ufeff{}"), "unexpected_bom");
  expectCode(() => parseStrictJson('{"x":"\\ud800"}'), "invalid_unicode_scalar");
  expectCode(() => parseCandidateTicket(makeTicketInput({ v: 2 })), "unsupported_version");
  expectCode(() => parseCandidateTicket(makeTicketInput({ unknown: true })), "unknown_field");
  expectCode(() => parseCandidateTicket(makeTicketInput({ token: "not-allowed" })), "sensitive_field");
  expectCode(
    () =>
      parseCandidateTicket(
        makeTicketInput({
          authContext: {
            authority: "gateway",
            algorithm: "ed25519",
            signerKeyEpoch: 7,
            signature: "ab".repeat(64),
            privateKey: "not-allowed",
          },
        }),
      ),
    "sensitive_field",
  );
  expectCode(() => parseCandidateTicket(makeTicketInput({ extensions: { badKey: "x" } })), "invalid_format");
  expectCode(() => parseCandidateTicket(makeTicketInput({ expiresAt: 1_800_000_010_000 })), "protocol_invariant");
  const compatible = parseCandidateTicket(makeTicketInput());
  assert.equal(Object.isFrozen(compatible), true);
  assert.equal(Object.isFrozen(compatible.limits), true);
  assert.equal(Object.isFrozen(compatible.allowedIceProfiles[0]), true);
});

test("candidate envelopes reject tampering, role swap, stale binding, relay candidates and over-limit indexes", () => {
  const binding = makeBinding();
  const ticket = makeTicket();
  const valid = makeCandidate(binding);
  verifyCandidateEnvelope(valid, binding, ticket, sha256);

  const tamperedAddress = parseCandidateEnvelope({
    ...makeCandidateInput(binding),
    candidate: { ...valid.candidate, address: "192.0.2.99" },
  });
  expectCode(() => verifyCandidateEnvelope(tamperedAddress, binding, ticket, sha256), "digest_mismatch");

  const roleSwap = parseCandidateEnvelope({
    ...makeCandidateInput(binding),
    senderRole: "gateway",
  });
  expectCode(() => verifyCandidateEnvelope(roleSwap, binding, ticket, sha256), "digest_mismatch");

  const wrongDigest = parseCandidateEnvelope({
    ...makeCandidateInput(binding),
    candidateDigest: DIGEST_C,
  });
  expectCode(() => verifyCandidateEnvelope(wrongDigest, binding, ticket, sha256), "digest_mismatch");

  const wrongFinal = parseCandidateEnvelope({
    ...makeCandidateInput(binding),
    p2pBindingDigest: DIGEST_C,
  });
  expectCode(() => verifyCandidateEnvelope(wrongFinal, binding, ticket, sha256), "digest_mismatch");

  const tcp = makeCandidate(binding, {
    candidate: { ...valid.candidate, transport: "tcp" },
  });
  expectCode(() => verifyCandidateEnvelope(tcp, binding, ticket, sha256), "unsupported_transport_profile");

  expectCode(
    () =>
      makeCandidate(binding, {
        candidate: { ...valid.candidate, type: "relay" },
      }),
    "invalid_format",
  );
  expectCode(
    () =>
      makeCandidate(binding, {
        candidate: { ...valid.candidate, type: "srflx" },
      }),
    "protocol_invariant",
  );
  expectCode(() => makeCandidate(binding, { candidateIndex: 32 }), "out_of_range");
  expectCode(() => parseCandidateEnvelope({ ...makeCandidateInput(binding), secret: 1 }), "sensitive_field");
});

test("authenticated signaling enforces staged digest references and offer/answer roles", () => {
  const phase = makePhaseBinding();
  const binding = makeBinding();
  const ticket = makeTicket();
  const now = 1_800_000_004_000;
  const offerInput = makeOfferEnvelopeInput(phase);
  const offer = parseSignalingEnvelope(offerInput);
  verifySignalingEnvelope(offer, phase, ticket, sha256, now);

  expectCode(
    () => parseSignalingEnvelope({ ...offerInput, senderRole: "gateway" }),
    "role_mismatch",
  );
  expectCode(
    () => parseSignalingEnvelope({ ...offerInput, p2pBindingDigest: binding.p2pBindingDigest }),
    "unknown_field",
  );
  expectCode(
    () => parseSignalingEnvelope({ ...offerInput, seq: 2 }),
    "sequence_out_of_order",
  );
  expectCode(
    () =>
      parseSignalingEnvelope({
        ...offerInput,
        webrtcDescription: { ...(offerInput.webrtcDescription as object), extra: true },
      }),
    "unknown_field",
  );
  expectCode(
    () =>
      parseSignalingEnvelope({
        ...offerInput,
        webrtcDescription: { ...(offerInput.webrtcDescription as object), privateKey: "x" },
      }),
    "sensitive_field",
  );

  const answerInput = makeAnswerEnvelopeInput(binding);
  const answer = parseSignalingEnvelope(answerInput);
  verifySignalingEnvelope(answer, binding, ticket, sha256, now);
  expectCode(
    () => parseSignalingEnvelope({ ...answerInput, senderRole: "mobile" }),
    "role_mismatch",
  );
  const tamperedAnswer = parseSignalingEnvelope({
    ...answerInput,
    webrtcDescription: {
      ...(answerInput.webrtcDescription as object),
      sdp: "tampered",
    },
  });
  expectCode(
    () => verifySignalingEnvelope(tamperedAnswer, binding, ticket, sha256, now),
    "digest_mismatch",
  );

  const preAnswerCandidate = makeCandidate(phase);
  const preAnswerBatch = makeCandidateBatchEnvelope(phase, {
    nonce: "33".repeat(32),
    candidates: [makeCandidateInput(phase)],
  });
  verifySignalingEnvelope(preAnswerBatch, phase, ticket, sha256, now);
  verifyCandidateEnvelope(preAnswerCandidate, phase, ticket, sha256);

  const postAnswerBatch = makeCandidateBatchEnvelope(binding);
  verifySignalingEnvelope(postAnswerBatch, binding, ticket, sha256, now);
  expectCode(
    () => verifySignalingEnvelope(postAnswerBatch, phase, ticket, sha256, now),
    "protocol_invariant",
  );

  const expiredNow = ticket.expiresAt;
  expectCode(
    () => verifySignalingEnvelope(offer, phase, ticket, sha256, expiredNow),
    "ticket_expired",
  );
  expectCode(
    () => verifySignalingEnvelope(offer, phase, ticket, sha256, ticket.issuedAt + 500),
    "future_dated",
  );

  const writeFenceGeneration = 7;
  const commitTokenDigest = deriveCommitTokenDigest(
    {
      p2pSessionId: SESSION_ID,
      connectionEpoch: 3,
      routeGeneration: ticket.routeGeneration,
      p2pBindingDigest: binding.p2pBindingDigest,
      writeFenceGeneration,
    },
    sha256,
  );
  const confirmInput = {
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
  const confirm = parseSignalingEnvelope(confirmInput);
  verifySignalingEnvelope(confirm, binding, ticket, sha256, now, { writeFenceGeneration });
  const tamperedConfirm = parseSignalingEnvelope({
    ...confirmInput,
    commitTokenDigest: DIGEST_C,
  });
  expectCode(
    () =>
      verifySignalingEnvelope(tamperedConfirm, binding, ticket, sha256, now, {
        writeFenceGeneration,
      }),
    "digest_mismatch",
  );
});

test("replay classification and sequence/quota guards distinguish idempotent duplicates", () => {
  const binding = makeBinding();
  const ticket = makeTicket();
  const input = makeOfferEnvelopeInput(binding);
  const first = parseSignalingEnvelope(input);
  const duplicate = parseSignalingEnvelope(input);
  assert.deepEqual(
    canonicalSignalingEnvelopeBytes(first),
    canonicalSignalingEnvelopeBytes(duplicate),
  );
  assert.equal(classifySignalingReplay(first, duplicate), "idempotent");

  const changedSeq = parseSignalingEnvelope({ ...input, nonce: "44".repeat(32) });
  expectCode(() => classifySignalingReplay(first, changedSeq), "replay_conflict");

  const batchSeq2 = makeCandidateBatchEnvelope(binding, { seq: 2, nonce: "33".repeat(32) });
  const sameNonceNewSeq = makeCandidateBatchEnvelope(binding, {
    seq: 3,
    nonce: "33".repeat(32),
  });
  expectCode(() => classifySignalingReplay(batchSeq2, sameNonceNewSeq), "nonce_reuse");

  const answerWithSameNonce = parseSignalingEnvelope(
    makeAnswerEnvelopeInput(binding, { nonce: NONCE_A }),
  );
  expectCode(() => classifySignalingReplay(first, answerWithSameNonce), "replay_conflict");

  assertNextSignalingSequence(undefined, first);
  expectCode(() => assertNextSignalingSequence(undefined, batchSeq2), "sequence_out_of_order");
  assertNextSignalingSequence(1, batchSeq2);
  expectCode(() => assertSignalingQuota(ticket, 33, 0), "quota_exceeded");
  expectCode(() => assertSignalingQuota(ticket, 1, 262_145), "quota_exceeded");
  expectCode(
    () => assertSignalingQuota(ticket, 1, 1, { mobile: 33, gateway: 0 }),
    "quota_exceeded",
  );

  const batch33 = Array.from({ length: 33 }, () => makeCandidateInput(binding));
  expectCode(
    () => makeCandidateBatchEnvelope(binding, { candidates: batch33 }),
    "out_of_range",
  );
  const distinct32 = Array.from({ length: 32 }, (_, index) => makeCandidate(binding, { candidateIndex: index }));
  assert.equal(distinct32.length, 32);
  assert.equal(
    makeCandidateBatchEnvelope(binding, { candidates: distinct32 }).type,
    "candidate-batch",
  );
  expectCode(
    () => makeCandidateBatchEnvelope(binding, { candidates: [distinct32[0], distinct32[0]] }),
    "protocol_invariant",
  );
  expectCode(
    () =>
      parseCandidateEnvelope({
        ...makeCandidateInput(binding),
        candidateIndex: 32,
      }),
    "out_of_range",
  );
});

test("redaction removes ICE credentials, SDP, addresses and candidate details", () => {
  const binding = makeBinding();
  const offer = parseSignalingEnvelope(makeOfferEnvelopeInput(binding));
  const redactedOffer = redactSignalingEnvelope(offer);
  const offered = JSON.stringify(redactedOffer);
  assert.equal(offered.includes("fixtureCredential01"), false);
  assert.equal(offered.includes("fixtureUfrag"), false);
  assert.equal(offered.includes("v=0"), false);
  assert.equal(offered.includes(offer.nonce), false);
  assert.equal(redactedOffer.descriptionRedacted, true);

  const candidate = makeCandidate(binding);
  const redactedCandidate = redactCandidateEnvelope(candidate);
  const candidateText = JSON.stringify(redactedCandidate);
  assert.equal(candidateText.includes("192.0.2.10"), false);
  assert.equal(candidateText.includes("49160"), false);
  assert.equal(redactedCandidate.addressPresent, true);
  assert.equal(redactedCandidate.candidateIndex, candidate.candidateIndex);
});
