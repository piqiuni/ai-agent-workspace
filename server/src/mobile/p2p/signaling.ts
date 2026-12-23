import {
  P2P_WIRE_VERSION,
  P2pContractError,
  assertExactEnvelopeBytesLimit,
  assertSignalingQuota,
  canonicalSignalingEnvelopeBytes,
  deriveCandidateEnvelopeDigest,
  parseSignalingEnvelope,
  verifySignalingEnvelope,
  type AnswerDescription,
  type AnswerSignalingEnvelope,
  type CandidateDescriptor,
  type CandidateEnvelope,
  type CandidateTicket,
  type ConfirmVerificationExpectation,
  type EndOfCandidatesSignalingEnvelope,
  type P2pBindingMaterial,
  type P2pRole,
  type Sha256Hex,
  type SignalingEnvelope,
  type SignalingPhaseBindingMaterial,
  type CandidateBatchSignalingEnvelope,
} from "@sovrel/p2p-transport";

import { gatewayP2pSha256 } from "./binding.js";
import {
  GatewayP2pError,
  gatewayP2pErrorFromContract,
  normalizeGatewayP2pError,
} from "./errors.js";

export interface GatewayP2pSignalingUsage {
  readonly envelopeCount: number;
  readonly cumulativeBytes: number;
  readonly mobileCandidates: number;
  readonly gatewayCandidates: number;
}

export const EMPTY_SIGNALING_USAGE: GatewayP2pSignalingUsage = Object.freeze({
  envelopeCount: 0,
  cumulativeBytes: 0,
  mobileCandidates: 0,
  gatewayCandidates: 0,
});

export function parseGatewayP2pSignaling(input: unknown): SignalingEnvelope {
  try {
    return parseSignalingEnvelope(input);
  } catch (error) {
    if (error instanceof P2pContractError) {
      throw gatewayP2pErrorFromContract(error, "p2p_invalid_request");
    }
    throw normalizeGatewayP2pError(error, "p2p_invalid_request");
  }
}

export function assertSignalingSender(envelope: SignalingEnvelope, role: P2pRole): void {
  if (envelope.senderRole !== role) {
    throw new GatewayP2pError(
      "p2p_binding_mismatch",
      `Signaling role must be ${role}`,
    );
  }
}

export function verifyGatewayP2pSignaling(
  envelope: SignalingEnvelope,
  material: SignalingPhaseBindingMaterial | P2pBindingMaterial,
  ticket: CandidateTicket,
  nowMs: number,
  options: ConfirmVerificationExpectation = {},
): void {
  try {
    verifySignalingEnvelope(envelope, material, ticket, gatewayP2pSha256, nowMs, options);
  } catch (error) {
    if (error instanceof P2pContractError) {
      throw gatewayP2pErrorFromContract(error, "p2p_binding_mismatch");
    }
    throw normalizeGatewayP2pError(error, "p2p_binding_mismatch");
  }
}

export function accountGatewayP2pSignaling(
  ticket: CandidateTicket,
  envelope: SignalingEnvelope,
  usage: GatewayP2pSignalingUsage,
  embeddedMobileCandidates = 0,
): GatewayP2pSignalingUsage {
  if (!Number.isSafeInteger(embeddedMobileCandidates) || embeddedMobileCandidates < 0) {
    throw new GatewayP2pError("p2p_invalid_request", "Embedded candidate count is invalid");
  }
  const bytes = canonicalSignalingEnvelopeBytes(envelope).byteLength;
  try {
    assertExactEnvelopeBytesLimit(
      canonicalSignalingEnvelopeBytes(envelope),
      ticket,
    );
    const mobileCandidates =
      usage.mobileCandidates +
      embeddedMobileCandidates +
      (envelope.type === "candidate-batch" && envelope.senderRole === "mobile"
        ? envelope.candidates.length
        : 0);
    const gatewayCandidates =
      usage.gatewayCandidates +
      (envelope.type === "candidate-batch" && envelope.senderRole === "gateway"
        ? envelope.candidates.length
        : 0);
    const next = Object.freeze({
      envelopeCount: usage.envelopeCount + 1,
      cumulativeBytes: usage.cumulativeBytes + bytes,
      mobileCandidates,
      gatewayCandidates,
    });
    assertSignalingQuota(ticket, next.envelopeCount, next.cumulativeBytes, {
      mobile: next.mobileCandidates,
      gateway: next.gatewayCandidates,
    });
    return next;
  } catch (error) {
    if (error instanceof P2pContractError) {
      throw gatewayP2pErrorFromContract(error, "p2p_limit_exceeded");
    }
    throw normalizeGatewayP2pError(error, "p2p_limit_exceeded");
  }
}

export function createGatewayCandidateBatchEnvelope(input: {
  readonly ticket: CandidateTicket;
  readonly material: SignalingPhaseBindingMaterial | P2pBindingMaterial;
  readonly seq: number;
  readonly nonce: Sha256Hex;
  readonly sentAt: number;
  readonly expiresAt: number;
  readonly candidates: readonly {
    readonly candidateIndex: number;
    readonly candidate: CandidateDescriptor;
  }[];
}): CandidateBatchSignalingEnvelope {
  const { ticket, material } = input;
  const finalDigest =
    material.stage === "final" ? material.p2pBindingDigest : undefined;
  const candidates = input.candidates.map(({ candidateIndex, candidate }) => {
    const unsignedCandidate = {
      v: P2P_WIRE_VERSION,
      p2pSessionId: ticket.p2pSessionId,
      senderRole: "gateway" as const,
      sessionScopeDigest: material.sessionScopeDigest,
      signalingBindingDigest: material.signalingBindingDigest,
      ...(finalDigest === undefined ? {} : { p2pBindingDigest: finalDigest }),
      candidateIndex,
      candidate,
      candidateDigest: "",
    } satisfies CandidateEnvelope;
    const candidateDigest = deriveCandidateEnvelopeDigest(
      unsignedCandidate,
      gatewayP2pSha256,
    );
    return Object.freeze({ ...unsignedCandidate, candidateDigest });
  });
  const raw = {
    v: P2P_WIRE_VERSION,
    type: "candidate-batch" as const,
    p2pSessionId: ticket.p2pSessionId,
    senderRole: "gateway" as const,
    seq: input.seq,
    nonce: input.nonce,
    sentAt: input.sentAt,
    expiresAt: input.expiresAt,
    sessionScopeDigest: material.sessionScopeDigest,
    signalingBindingDigest: material.signalingBindingDigest,
    ...(finalDigest === undefined ? {} : { p2pBindingDigest: finalDigest }),
    candidates: Object.freeze(candidates),
  };
  return parseGatewayP2pSignaling(raw) as CandidateBatchSignalingEnvelope;
}

export function createGatewayEndOfCandidatesEnvelope(input: {
  readonly ticket: CandidateTicket;
  readonly material: SignalingPhaseBindingMaterial | P2pBindingMaterial;
  readonly seq: number;
  readonly nonce: Sha256Hex;
  readonly sentAt: number;
  readonly expiresAt: number;
  readonly candidateCount: number;
}): EndOfCandidatesSignalingEnvelope {
  const finalDigest =
    input.material.stage === "final" ? input.material.p2pBindingDigest : undefined;
  return parseGatewayP2pSignaling({
    v: P2P_WIRE_VERSION,
    type: "end-of-candidates",
    p2pSessionId: input.ticket.p2pSessionId,
    senderRole: "gateway",
    seq: input.seq,
    nonce: input.nonce,
    sentAt: input.sentAt,
    expiresAt: input.expiresAt,
    sessionScopeDigest: input.material.sessionScopeDigest,
    signalingBindingDigest: input.material.signalingBindingDigest,
    ...(finalDigest === undefined ? {} : { p2pBindingDigest: finalDigest }),
    candidateCount: input.candidateCount,
  }) as EndOfCandidatesSignalingEnvelope;
}

export function createGatewayAnswerEnvelope(input: {
  readonly ticket: CandidateTicket;
  readonly material: P2pBindingMaterial;
  readonly answer: AnswerDescription;
  readonly nonce: Sha256Hex;
  readonly sentAt: number;
  readonly expiresAt: number;
}): AnswerSignalingEnvelope {
  const raw = {
    v: P2P_WIRE_VERSION,
    type: "answer" as const,
    p2pSessionId: input.ticket.p2pSessionId,
    senderRole: "gateway" as const,
    seq: 1,
    nonce: input.nonce,
    sentAt: input.sentAt,
    expiresAt: input.expiresAt,
    sessionScopeDigest: input.material.sessionScopeDigest,
    signalingBindingDigest: input.material.signalingBindingDigest,
    answerDigest: input.material.answerDigest,
    transportProfileDigest: input.material.transportProfileDigest,
    p2pBindingDigest: input.material.p2pBindingDigest,
    webrtcDescription: input.answer,
  };
  return parseGatewayP2pSignaling(raw) as AnswerSignalingEnvelope;
}

export function requireSignalingType<T extends SignalingEnvelope["type"]>(
  envelope: SignalingEnvelope,
  type: T,
): Extract<SignalingEnvelope, { readonly type: T }> {
  if (envelope.type !== type) {
    throw new GatewayP2pError(
      "p2p_invalid_request",
      `Expected ${type} signaling envelope`,
    );
  }
  return envelope as Extract<SignalingEnvelope, { readonly type: T }>;
}

