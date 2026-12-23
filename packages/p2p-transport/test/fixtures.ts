import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type {
  AnswerDescription,
  CandidateDescriptor,
  CandidateTicket,
  OfferDescription,
  P2pBindingMaterial,
  QualityPolicy,
  QualityReport,
  SignalingEnvelope,
  SignalingPhaseBindingMaterial,
} from "../src/index.js";
import {
  PRIMARY_TRANSPORT_PROFILE,
  createP2pBindingMaterial,
  createSignalingPhaseBindingMaterial,
  deriveCandidateEnvelopeDigest,
  parseAnswerDescription,
  parseCandidateEnvelope,
  parseCandidateTicket,
  parseOfferDescription,
  parseQualityPolicy,
  parseQualityReport,
  parseSignalingEnvelope,
  parseTransportProfile,
} from "../src/index.js";

export const SESSION_ID = "11111111-2222-4333-8444-555555555555";
export const DIGEST_A = "01".repeat(32);
export const DIGEST_B = "02".repeat(32);
export const DIGEST_C = "03".repeat(32);
export const NONCE_A = "11".repeat(32);
export const NONCE_B = "22".repeat(32);
export const DTLS_FINGERPRINT = Array.from({ length: 32 }, () => "AA").join(":");

export function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

export function makeTicketInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    bindingVersion: "p2p-binding-v1",
    protocolVersion: "mobile-protocol-v1",
    transportVersion: "p2p-transport-v1",
    signalingVersion: "p2p-signaling-v1",
    gatewayId: "gateway.fixture-1",
    deviceId: "device.fixture-1",
    gatewayKeyEpoch: 7,
    deviceKeyEpoch: 9,
    grantRevision: 12,
    capabilitySetDigest: DIGEST_A,
    p2pPolicyRevision: 4,
    killGeneration: 3,
    routeGeneration: 42,
    p2pSessionId: SESSION_ID,
    bootstrapDigest: DIGEST_B,
    connectionNonce: NONCE_A,
    offererRole: "mobile",
    answererRole: "gateway",
    allowedIceProfiles: [
      {
        id: "p2p.ice-udp",
        transport: "udp",
        stunMode: "self-hosted",
        stunServiceId: "stun.fixture-1",
        turnEnabled: false,
        publicStunEnabled: false,
      },
    ],
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx: true,
      gatherRelay: false,
      trickle: true,
      maxCandidatesPerEnd: 32,
    },
    limits: {
      maxCandidatesPerEnd: 32,
      maxSignalingEnvelopes: 32,
      maxEnvelopeBytes: 65_536,
      maxTotalCiphertextBytes: 262_144,
      maxLogicalMessageBytes: 524_288,
      maxFragments: 16,
    },
    issuedAt: 1_800_000_000_000,
    expiresAt: 1_800_000_015_000,
    authContext: {
      authority: "gateway",
      algorithm: "ed25519",
      signerKeyEpoch: 7,
      signature: "ab".repeat(64),
    },
    extensions: {
      "sovrel.example": "compat-v1",
    },
    ...overrides,
  };
}

export function makeTicket(overrides: Record<string, unknown> = {}): CandidateTicket {
  return parseCandidateTicket(makeTicketInput(overrides));
}

export function makeOfferInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    descriptionType: "offer",
    sdp: "v=0\r\na=ice-ufrag:fixtureUfrag\r\na=ice-pwd:fixtureCredential01\r\n",
    iceUfrag: "fixtureUfrag",
    icePassword: "fixtureCredential01",
    dtlsRole: "actpass",
    dtlsFingerprints: [{ algorithm: "sha-256", value: DTLS_FINGERPRINT }],
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx: true,
      gatherRelay: false,
      trickle: true,
      maxCandidatesPerEnd: 32,
    },
    ...overrides,
  };
}

export function makeOffer(overrides: Record<string, unknown> = {}): OfferDescription {
  return parseOfferDescription(makeOfferInput(overrides));
}

export function makeAnswerInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...makeOfferInput(),
    descriptionType: "answer",
    sdp: "v=0\r\na=ice-ufrag:answerUfrag\r\na=ice-pwd:answerCredential01\r\n",
    iceUfrag: "answerUfrag",
    icePassword: "answerCredential01",
    dtlsRole: "active",
    ...overrides,
  };
}

export function makeAnswer(overrides: Record<string, unknown> = {}): AnswerDescription {
  return parseAnswerDescription(makeAnswerInput(overrides));
}

export function makeBinding(): P2pBindingMaterial {
  return createP2pBindingMaterial(
    makeTicket(),
    makeOffer(),
    makeAnswer(),
    parseTransportProfile(PRIMARY_TRANSPORT_PROFILE),
    sha256,
  );
}

export function makePhaseBinding() {
  return createSignalingPhaseBindingMaterial(makeTicket(), makeOffer(), sha256);
}

export function makeCandidateInput(
  binding: P2pBindingMaterial | SignalingPhaseBindingMaterial = makeBinding(),
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    v: 1,
    p2pSessionId: SESSION_ID,
    senderRole: "mobile",
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: binding.signalingBindingDigest,
    ...("p2pBindingDigest" in binding ? { p2pBindingDigest: binding.p2pBindingDigest } : {}),
    candidateIndex: 0,
    candidate: {
      foundation: "fixtureF",
      component: "rtp",
      transport: "udp",
      address: "192.0.2.10",
      port: 49_160,
      priority: 2_122_260_223,
      type: "host",
    },
    ...overrides,
  };
  const parsed = parseCandidateEnvelope({
    ...base,
    candidateDigest: DIGEST_C,
  });
  return {
    ...base,
    candidateDigest: deriveCandidateEnvelopeDigest(parsed, sha256),
  };
}

export function makeCandidate(
  binding: P2pBindingMaterial | SignalingPhaseBindingMaterial = makeBinding(),
  overrides: Record<string, unknown> = {},
) {
  return parseCandidateEnvelope(makeCandidateInput(binding, overrides));
}

export function makeOfferEnvelopeInput(
  binding: P2pBindingMaterial | SignalingPhaseBindingMaterial = makeBinding(),
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    type: "offer",
    p2pSessionId: SESSION_ID,
    senderRole: "mobile",
    seq: 1,
    nonce: NONCE_A,
    sentAt: 1_800_000_001_000,
    expiresAt: 1_800_000_010_000,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: binding.signalingBindingDigest,
    offerDigest: binding.offerDigest,
    webrtcDescription: makeOfferInput(),
    ...overrides,
  };
}

export function makeAnswerEnvelopeInput(
  binding = makeBinding(),
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    type: "answer",
    p2pSessionId: SESSION_ID,
    senderRole: "gateway",
    seq: 1,
    nonce: NONCE_B,
    sentAt: 1_800_000_002_000,
    expiresAt: 1_800_000_011_000,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: binding.signalingBindingDigest,
    answerDigest: binding.answerDigest,
    transportProfileDigest: binding.transportProfileDigest,
    p2pBindingDigest: binding.p2pBindingDigest,
    webrtcDescription: makeAnswerInput(),
    ...overrides,
  };
}

export function makeCandidateBatchEnvelope(
  binding: P2pBindingMaterial | SignalingPhaseBindingMaterial = makeBinding(),
  overrides: Record<string, unknown> = {},
): SignalingEnvelope {
  return parseSignalingEnvelope({
    v: 1,
    type: "candidate-batch",
    p2pSessionId: SESSION_ID,
    senderRole: "mobile",
    seq: 2,
    nonce: "33".repeat(32),
    sentAt: 1_800_000_003_000,
    expiresAt: 1_800_000_012_000,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: binding.signalingBindingDigest,
    ...("p2pBindingDigest" in binding ? { p2pBindingDigest: binding.p2pBindingDigest } : {}),
    candidates: [makeCandidateInput(binding)],
    ...overrides,
  });
}

export function makeQualityPolicyInput(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    v: 1,
    policyVersion: "p2p-quality-policy-v1",
    policyRevision: 4,
    killGeneration: 3,
    minRelayValidSamples: 40,
    minDirectValidSamples: 40,
    windowDurationMs: 5_000,
    minRttImprovementBps: 1_500,
    minThroughputGainBps: 2_000,
    maxP95RegressionBps: 1_000,
    maxFailureRatioBps: 500,
    consecutivePassWindows: 3,
    consecutiveDegradeWindows: 3,
    retryCooldownMs: 30_000,
    ...overrides,
  };
}

export function makeQualityPolicy(overrides: Record<string, unknown> = {}): QualityPolicy {
  return parseQualityPolicy(makeQualityPolicyInput(overrides));
}

export function makeQualityReportInput(
  path: "relay" | "direct",
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const relay = path === "relay";
  return {
    v: 1,
    policyVersion: "p2p-quality-policy-v1",
    policyRevision: 4,
    killGeneration: 3,
    routeGeneration: 42,
    p2pSessionId: SESSION_ID,
    p2pBindingDigest: DIGEST_C,
    path,
    windowIndex: 0,
    comparedNetworkStateDigest: DIGEST_A,
    probeVersion: "p2p-quality-probe-v1",
    windowStartedAt: 1_800_000_020_000,
    windowEndedAt: 1_800_000_025_000,
    completeWindow: true,
    validSamples: 50,
    failedSamples: relay ? 2 : 1,
    timeoutSamples: 0,
    rttP50Micros: relay ? 10_000 : 7_000,
    rttP95Micros: relay ? 16_000 : 15_000,
    throughputBytesPerSecond: relay ? 2_000_000 : 3_000_000,
    ...overrides,
  };
}

export function makeQualityReport(
  path: "relay" | "direct",
  overrides: Record<string, unknown> = {},
): QualityReport {
  return parseQualityReport(makeQualityReportInput(path, overrides));
}

export function loadGolden(): Record<string, any> {
  const url = new URL("./golden/p2p-transport-v1.json", import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as Record<string, any>;
}
