import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveAnswerDigest,
  deriveCommitTokenDigest,
  deriveFinalBindingDigest,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
} from "../src/p2p/index.js";

const FINGERPRINT = Array.from({ length: 32 }, () => "AA").join(":");
const CANDIDATE_POLICY = {
  gatherHost: true,
  gatherSrflx: true,
  gatherRelay: false as const,
  trickle: true as const,
  maxCandidatesPerEnd: 32,
};

test("#465 golden vectors: session, offer, signaling, answer, and final digests match", () => {
  const sessionScope = deriveSessionScopeDigest({
    gatewayId: "gateway.fixture-1",
    deviceId: "device.fixture-1",
    gatewayKeyEpoch: 7,
    deviceKeyEpoch: 9,
    grantRevision: 12,
    capabilitySetDigest: "01".repeat(32),
    p2pPolicyRevision: 4,
    killGeneration: 3,
    routeGeneration: 42,
    p2pSessionId: "11111111-2222-4333-8444-555555555555",
    candidateTicketDigest:
      "295f6a24e1a56d8173b8574cfe6a7a1dd5328bf8593b714824ba15a10967b4d8",
    bootstrapDigest: "02".repeat(32),
    connectionNonce: "11".repeat(32),
  });
  assert.equal(
    sessionScope,
    "a5352404c27b89338fa22b449592c2c4fac09d1168bb8774f6b4c1f0e48d21c0",
  );

  const offerDigest = deriveOfferDigest({
    descriptionType: "offer",
    sdp: "v=0\r\na=ice-ufrag:fixtureUfrag\r\na=ice-pwd:fixtureCredential01\r\n",
    iceUfrag: "fixtureUfrag",
    icePassword: "fixtureCredential01",
    dtlsRole: "actpass",
    dtlsFingerprints: [{ algorithm: "sha-256", value: FINGERPRINT }],
    candidatePolicy: CANDIDATE_POLICY,
  });
  assert.equal(
    offerDigest,
    "62dd67f0b2f5630e9bc526541a296ec506c8ee208db0a5a4135038981fcff4e0",
  );

  const signalingBinding = deriveSignalingBindingDigest(sessionScope, offerDigest);
  assert.equal(
    signalingBinding,
    "d2fc5f915abf73ae4b51f6753adfdc1bc7f06679139ddc834fa1dfd28a738989",
  );

  const answerDigest = deriveAnswerDigest({
    descriptionType: "answer",
    sdp: "v=0\r\na=ice-ufrag:answerUfrag\r\na=ice-pwd:answerCredential01\r\n",
    iceUfrag: "answerUfrag",
    icePassword: "answerCredential01",
    dtlsRole: "active",
    dtlsFingerprints: [{ algorithm: "sha-256", value: FINGERPRINT }],
    candidatePolicy: CANDIDATE_POLICY,
  });
  assert.equal(
    answerDigest,
    "136374507c16b76dd546f50027ce2863897c2b1cec5aaac37b9289c8058a5ed0",
  );

  const transportProfileDigest =
    "a71e9ae9982e49503e40bfa1f0d27033c4f673ce85a6b32a66cafd5c96a8645e";
  assert.equal(
    deriveFinalBindingDigest(
      sessionScope,
      offerDigest,
      answerDigest,
      transportProfileDigest,
    ),
    "4ae0d5b7bd7b463640097295cdbfd3b4791e45087e84eaeecc34da741a8d2365",
  );
  assert.equal(
    deriveCommitTokenDigest({
      p2pSessionId: "11111111-2222-4333-8444-555555555555",
      connectionEpoch: 3,
      routeGeneration: 42,
      p2pBindingDigest:
        "4ae0d5b7bd7b463640097295cdbfd3b4791e45087e84eaeecc34da741a8d2365",
      writeFenceGeneration: 7,
    }),
    "3e61ad950578a94ad4fa50ec388dd32b07d5912b8693c9e0079160a34b1f3cfb",
  );
});
