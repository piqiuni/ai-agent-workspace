import assert from "node:assert/strict";
import test from "node:test";
import {
  PRIMARY_TRANSPORT_PROFILE,
  buildSessionScope,
  bytesToHex,
  createP2pBindingMaterial,
  deriveAnswerDigest,
  deriveCandidateTicketDigest,
  deriveFinalBindingDigest,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
  deriveTransportProfileDigest,
  encodeAnswerDigestInput,
  encodeCandidateTicketDigestInput,
  encodeFinalBindingDigestInput,
  encodeOfferDigestInput,
  encodeSessionScopeDigestInput,
  encodeSignalingBindingDigestInput,
  encodeTransportProfileDigestInput,
  parseTransportProfile,
} from "../src/index.js";
import {
  DIGEST_A,
  DIGEST_B,
  DIGEST_C,
  loadGolden,
  makeAnswer,
  makeOffer,
  makeTicket,
  sha256,
} from "./fixtures.js";

test("golden vectors freeze the staged SHA-256 preimages and digests", () => {
  const golden = loadGolden();
  const ticket = makeTicket();
  const offer = makeOffer();
  const answer = makeAnswer();
  const profile = parseTransportProfile(PRIMARY_TRANSPORT_PROFILE);
  const material = createP2pBindingMaterial(ticket, offer, answer, profile, sha256);

  assert.equal(bytesToHex(encodeCandidateTicketDigestInput(ticket)), golden.candidateTicket.preimageHex);
  assert.equal(material.candidateTicketDigest, golden.candidateTicket.digestHex);
  assert.equal(bytesToHex(encodeSessionScopeDigestInput(material.sessionScope)), golden.sessionScope.preimageHex);
  assert.equal(material.sessionScopeDigest, golden.sessionScope.digestHex);
  assert.equal(bytesToHex(encodeOfferDigestInput(offer)), golden.offer.preimageHex);
  assert.equal(material.offerDigest, golden.offer.digestHex);
  assert.equal(
    bytesToHex(
      encodeSignalingBindingDigestInput(material.sessionScopeDigest, material.offerDigest),
    ),
    golden.signalingBinding.preimageHex,
  );
  assert.equal(material.signalingBindingDigest, golden.signalingBinding.digestHex);
  assert.equal(bytesToHex(encodeAnswerDigestInput(answer)), golden.answer.preimageHex);
  assert.equal(material.answerDigest, golden.answer.digestHex);
  assert.equal(bytesToHex(encodeTransportProfileDigestInput(profile)), golden.transportProfile.preimageHex);
  assert.equal(material.transportProfileDigest, golden.transportProfile.digestHex);
  assert.equal(
    bytesToHex(
      encodeFinalBindingDigestInput(
        material.sessionScopeDigest,
        material.offerDigest,
        material.answerDigest,
        material.transportProfileDigest,
      ),
    ),
    golden.finalBinding.preimageHex,
  );
  assert.equal(material.p2pBindingDigest, golden.finalBinding.digestHex);
});

test("binding digest formulas concatenate raw 32-byte digests after the exact ADR domains", () => {
  const scope = "10".repeat(32);
  const offer = "20".repeat(32);
  const answer = "30".repeat(32);
  const profile = "40".repeat(32);
  const signaling = encodeSignalingBindingDigestInput(scope, offer);
  assert.equal(
    bytesToHex(signaling),
    bytesToHex(Buffer.from("sovrel-p2p-signaling-binding-v1\0", "utf8")) +
      scope +
      offer,
  );
  const final = encodeFinalBindingDigestInput(scope, offer, answer, profile);
  assert.equal(
    bytesToHex(final),
    bytesToHex(Buffer.from("sovrel-p2p-final-binding-v1\0", "utf8")) +
      scope +
      offer +
      answer +
      profile,
  );
});

test("every sessionScope field and offer/answer/profile input changes the expected stage", () => {
  const baseTicket = makeTicket();
  const baseOffer = makeOffer();
  const baseAnswer = makeAnswer();
  const profile = parseTransportProfile(PRIMARY_TRANSPORT_PROFILE);
  const base = createP2pBindingMaterial(baseTicket, baseOffer, baseAnswer, profile, sha256);

  const sessionDependencies = [
    makeTicket({ gatewayId: "gateway.fixture-2" }),
    makeTicket({ deviceId: "device.fixture-2" }),
    makeTicket({
      gatewayKeyEpoch: 8,
      authContext: {
        authority: "gateway",
        algorithm: "ed25519",
        signerKeyEpoch: 8,
        signature: "ab".repeat(64),
      },
    }),
    makeTicket({ deviceKeyEpoch: 10 }),
    makeTicket({ grantRevision: 13 }),
    makeTicket({ capabilitySetDigest: DIGEST_C }),
    makeTicket({ p2pPolicyRevision: 5 }),
    makeTicket({ killGeneration: 4 }),
    makeTicket({ routeGeneration: 43 }),
    makeTicket({ p2pSessionId: "11111111-2222-4333-8444-555555555556" }),
    makeTicket({ bootstrapDigest: DIGEST_C }),
    makeTicket({ connectionNonce: "12".repeat(32) }),
    makeTicket({
      candidatePolicy: {
        gatherHost: true,
        gatherSrflx: true,
        gatherRelay: false,
        trickle: true,
        maxCandidatesPerEnd: 31,
      },
    }),
    makeTicket({
      candidatePolicy: {
        gatherHost: true,
        gatherSrflx: false,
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
    makeTicket({
      candidatePolicy: {
        gatherHost: true,
        gatherSrflx: true,
        gatherRelay: false,
        trickle: true,
        maxCandidatesPerEnd: 31,
      },
      limits: {
        maxCandidatesPerEnd: 31,
        maxSignalingEnvelopes: 32,
        maxEnvelopeBytes: 65_536,
        maxTotalCiphertextBytes: 262_144,
        maxLogicalMessageBytes: 524_288,
        maxFragments: 16,
      },
    }),
  ];
  for (const ticket of sessionDependencies) {
    const candidateTicketDigest = deriveCandidateTicketDigest(ticket, sha256);
    const scope = buildSessionScope(ticket, candidateTicketDigest);
    assert.notEqual(deriveSessionScopeDigest(scope, sha256), base.sessionScopeDigest);
  }

  const offerVariant = makeOffer({ icePassword: "fixtureCredential02" });
  const offerDigest = deriveOfferDigest(offerVariant, sha256);
  assert.notEqual(offerDigest, base.offerDigest);
  assert.notEqual(
    deriveSignalingBindingDigest(base.sessionScopeDigest, offerDigest, sha256),
    base.signalingBindingDigest,
  );
  assert.equal(
    createP2pBindingMaterial(baseTicket, offerVariant, baseAnswer, profile, sha256)
      .signalingBindingDigest === base.signalingBindingDigest,
    false,
  );

  const answerVariant = makeAnswer({ dtlsRole: "passive" });
  const answerDigest = deriveAnswerDigest(answerVariant, sha256);
  assert.notEqual(answerDigest, base.answerDigest);
  assert.equal(
    deriveFinalBindingDigest(
      base.sessionScopeDigest,
      base.offerDigest,
      answerDigest,
      base.transportProfileDigest,
      sha256,
    ) === base.p2pBindingDigest,
    false,
  );
  assert.equal(
    deriveTransportProfileDigest(
      parseTransportProfile({ ...PRIMARY_TRANSPORT_PROFILE, maxMessageSize: 270_000 }),
      sha256,
    ) === base.transportProfileDigest,
    false,
  );
});

test("candidateTicketDigest excludes signature/auth context and extensions", () => {
  const base = makeTicket();
  const unsignedA = makeTicket({
    authContext: {
      authority: "gateway",
      algorithm: "ed25519",
      signerKeyEpoch: 7,
      signature: "cd".repeat(64),
    },
    extensions: { "sovrel.other": 1 },
  });
  assert.equal(
    deriveCandidateTicketDigest(base, sha256),
    deriveCandidateTicketDigest(unsignedA, sha256),
  );
  assert.notEqual(
    deriveCandidateTicketDigest(makeTicket({ bootstrapDigest: DIGEST_C }), sha256),
    deriveCandidateTicketDigest(base, sha256),
  );
});
