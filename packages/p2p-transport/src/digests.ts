import { bytesToHex, concatBytes, hexToBytes, utf8Encode } from "./bytes.js";
import { encodeDomainFields, type CanonicalValue } from "./canonical.js";
import {
  ANSWER_DIGEST_DOMAIN,
  CANDIDATE_ENVELOPE_DIGEST_DOMAIN,
  CANDIDATE_TICKET_DIGEST_DOMAIN,
  COMMIT_TOKEN_DIGEST_DOMAIN,
  FINAL_BINDING_DIGEST_DOMAIN,
  OFFER_DIGEST_DOMAIN,
  P2P_DIGEST_BYTES,
  SESSION_SCOPE_DIGEST_DOMAIN,
  SIGNALING_BINDING_DIGEST_DOMAIN,
  TRANSPORT_PROFILE_DIGEST_DOMAIN,
} from "./constants.js";
import { P2pContractError } from "./errors.js";
import { deepFreeze } from "./validation-core.js";
import type {
  AnswerDescription,
  CandidateEnvelope,
  CandidateTicket,
  CommitTokenBinding,
  OfferDescription,
  P2pBindingMaterial,
  SessionScope,
  Sha256Hex,
  SignalingPhaseBindingMaterial,
  TransportProfile,
} from "./types.js";

export type Sha256Function = (preimage: Uint8Array) => Uint8Array;

function digestWithSha256(preimage: Uint8Array, sha256: Sha256Function): Sha256Hex {
  const digest = sha256(preimage);
  if (!(digest instanceof Uint8Array) || digest.length !== P2P_DIGEST_BYTES) {
    throw new P2pContractError(
      "digest_verification_failed",
      "SHA-256 function must return exactly 32 bytes",
      "$",
    );
  }
  return bytesToHex(digest);
}

function digestBytes(hex: Sha256Hex): Uint8Array {
  return hexToBytes(hex);
}

function profileFields(profile: TransportProfile): readonly CanonicalValue[] {
  return [
    profile.version,
    profile.kind,
    profile.dataChannelLabel,
    profile.reliable,
    profile.ordered,
    profile.binary,
    profile.payloadVersion,
    profile.maxMessageSize,
    profile.maxNoiseOuterFrameBytes,
    profile.maxNoiseApplicationPayloadBytes,
    profile.maxFragmentCount,
    profile.maxLogicalMessageBytes,
  ];
}

function descriptionFields(description: OfferDescription | AnswerDescription): readonly CanonicalValue[] {
  return [
    description.descriptionType,
    description.sdp,
    description.iceUfrag,
    description.icePassword,
    description.dtlsRole,
    description.dtlsFingerprints.map((item) => [item.algorithm, item.value]),
    [
      description.candidatePolicy.gatherHost,
      description.candidatePolicy.gatherSrflx,
      description.candidatePolicy.gatherRelay,
      description.candidatePolicy.trickle,
      description.candidatePolicy.maxCandidatesPerEnd,
    ],
  ];
}

export function encodeCandidateTicketDigestInput(ticket: CandidateTicket): Uint8Array {
  const fields: readonly CanonicalValue[] = [
    ticket.v,
    ticket.bindingVersion,
    ticket.protocolVersion,
    ticket.transportVersion,
    ticket.signalingVersion,
    ticket.gatewayId,
    ticket.deviceId,
    ticket.gatewayKeyEpoch,
    ticket.deviceKeyEpoch,
    ticket.grantRevision,
    digestBytes(ticket.capabilitySetDigest),
    ticket.p2pPolicyRevision,
    ticket.killGeneration,
    ticket.routeGeneration,
    ticket.p2pSessionId,
    digestBytes(ticket.bootstrapDigest),
    digestBytes(ticket.connectionNonce),
    ticket.offererRole,
    ticket.answererRole,
    ticket.allowedIceProfiles.map((profile) => [
      profile.id,
      profile.transport,
      profile.stunMode,
      profile.stunServiceId ?? "",
      profile.turnEnabled,
      profile.publicStunEnabled,
    ]),
    [
      ticket.candidatePolicy.gatherHost,
      ticket.candidatePolicy.gatherSrflx,
      ticket.candidatePolicy.gatherRelay,
      ticket.candidatePolicy.trickle,
      ticket.candidatePolicy.maxCandidatesPerEnd,
    ],
    [
      ticket.limits.maxCandidatesPerEnd,
      ticket.limits.maxSignalingEnvelopes,
      ticket.limits.maxEnvelopeBytes,
      ticket.limits.maxTotalCiphertextBytes,
      ticket.limits.maxLogicalMessageBytes,
      ticket.limits.maxFragments,
    ],
    ticket.issuedAt,
    ticket.expiresAt,
  ];
  return encodeDomainFields(CANDIDATE_TICKET_DIGEST_DOMAIN, fields);
}

export function buildSessionScope(
  ticket: CandidateTicket,
  candidateTicketDigest: Sha256Hex,
): SessionScope {
  hexToBytes(candidateTicketDigest);
  return deepFreeze({
    bindingVersion: ticket.bindingVersion,
    protocolVersion: ticket.protocolVersion,
    transportVersion: ticket.transportVersion,
    gatewayId: ticket.gatewayId,
    deviceId: ticket.deviceId,
    gatewayKeyEpoch: ticket.gatewayKeyEpoch,
    deviceKeyEpoch: ticket.deviceKeyEpoch,
    grantRevision: ticket.grantRevision,
    capabilitySetDigest: ticket.capabilitySetDigest,
    p2pPolicyRevision: ticket.p2pPolicyRevision,
    killGeneration: ticket.killGeneration,
    routeGeneration: ticket.routeGeneration,
    p2pSessionId: ticket.p2pSessionId,
    candidateTicketDigest,
    bootstrapDigest: ticket.bootstrapDigest,
    connectionNonce: ticket.connectionNonce,
  });
}

export function encodeSessionScopeDigestInput(scope: SessionScope): Uint8Array {
  return encodeDomainFields(SESSION_SCOPE_DIGEST_DOMAIN, [
    scope.bindingVersion,
    scope.protocolVersion,
    scope.transportVersion,
    scope.gatewayId,
    scope.deviceId,
    scope.gatewayKeyEpoch,
    scope.deviceKeyEpoch,
    scope.grantRevision,
    digestBytes(scope.capabilitySetDigest),
    scope.p2pPolicyRevision,
    scope.killGeneration,
    scope.routeGeneration,
    scope.p2pSessionId,
    digestBytes(scope.candidateTicketDigest),
    digestBytes(scope.bootstrapDigest),
    digestBytes(scope.connectionNonce),
  ]);
}

export function encodeOfferDigestInput(description: OfferDescription): Uint8Array {
  return encodeDomainFields(OFFER_DIGEST_DOMAIN, descriptionFields(description));
}

export function encodeAnswerDigestInput(description: AnswerDescription): Uint8Array {
  return encodeDomainFields(ANSWER_DIGEST_DOMAIN, descriptionFields(description));
}

export function encodeTransportProfileDigestInput(profile: TransportProfile): Uint8Array {
  return encodeDomainFields(TRANSPORT_PROFILE_DIGEST_DOMAIN, profileFields(profile));
}

export function encodeSignalingBindingDigestInput(
  sessionScopeDigest: Sha256Hex,
  offerDigest: Sha256Hex,
): Uint8Array {
  return concatBytes(
    utf8Encode(SIGNALING_BINDING_DIGEST_DOMAIN),
    digestBytes(sessionScopeDigest),
    digestBytes(offerDigest),
  );
}

export function encodeFinalBindingDigestInput(
  sessionScopeDigest: Sha256Hex,
  offerDigest: Sha256Hex,
  answerDigest: Sha256Hex,
  transportProfileDigest: Sha256Hex,
): Uint8Array {
  return concatBytes(
    utf8Encode(FINAL_BINDING_DIGEST_DOMAIN),
    digestBytes(sessionScopeDigest),
    digestBytes(offerDigest),
    digestBytes(answerDigest),
    digestBytes(transportProfileDigest),
  );
}

export function encodeCandidateEnvelopeDigestInput(
  envelope: CandidateEnvelope,
): Uint8Array {
  const hasFinalBinding = envelope.p2pBindingDigest !== undefined;
  const candidate = envelope.candidate;
  const hasRelatedAddress = candidate.relatedAddress !== undefined;
  const hasRelatedPort = candidate.relatedPort !== undefined;
  return encodeDomainFields(CANDIDATE_ENVELOPE_DIGEST_DOMAIN, [
    envelope.v,
    envelope.p2pSessionId,
    envelope.senderRole,
    digestBytes(envelope.sessionScopeDigest),
    digestBytes(envelope.signalingBindingDigest),
    hasFinalBinding,
    ...(hasFinalBinding ? [digestBytes(envelope.p2pBindingDigest ?? "")] : []),
    envelope.candidateIndex,
    candidate.foundation,
    candidate.component,
    candidate.transport,
    candidate.address,
    candidate.port,
    candidate.priority,
    candidate.type,
    hasRelatedAddress,
    hasRelatedAddress ? (candidate.relatedAddress ?? "") : "",
    hasRelatedPort,
    hasRelatedPort ? (candidate.relatedPort ?? 0) : 0,
  ]);
}

export function encodeCommitTokenDigestInput(binding: CommitTokenBinding): Uint8Array {
  return encodeDomainFields(COMMIT_TOKEN_DIGEST_DOMAIN, [
    binding.p2pSessionId,
    binding.connectionEpoch,
    binding.routeGeneration,
    digestBytes(binding.p2pBindingDigest),
    binding.writeFenceGeneration,
  ]);
}

export function deriveCandidateTicketDigest(
  ticket: CandidateTicket,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeCandidateTicketDigestInput(ticket), sha256);
}

export function deriveSessionScopeDigest(
  scope: SessionScope,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeSessionScopeDigestInput(scope), sha256);
}

export function deriveOfferDigest(
  description: OfferDescription,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeOfferDigestInput(description), sha256);
}

export function deriveAnswerDigest(
  description: AnswerDescription,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeAnswerDigestInput(description), sha256);
}

export function deriveTransportProfileDigest(
  profile: TransportProfile,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeTransportProfileDigestInput(profile), sha256);
}

export function deriveSignalingBindingDigest(
  sessionScopeDigest: Sha256Hex,
  offerDigest: Sha256Hex,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(
    encodeSignalingBindingDigestInput(sessionScopeDigest, offerDigest),
    sha256,
  );
}

export function deriveFinalBindingDigest(
  sessionScopeDigest: Sha256Hex,
  offerDigest: Sha256Hex,
  answerDigest: Sha256Hex,
  transportProfileDigest: Sha256Hex,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(
    encodeFinalBindingDigestInput(
      sessionScopeDigest,
      offerDigest,
      answerDigest,
      transportProfileDigest,
    ),
    sha256,
  );
}

export function deriveCandidateEnvelopeDigest(
  envelope: CandidateEnvelope,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeCandidateEnvelopeDigestInput(envelope), sha256);
}

export function deriveCommitTokenDigest(
  binding: CommitTokenBinding,
  sha256: Sha256Function,
): Sha256Hex {
  return digestWithSha256(encodeCommitTokenDigestInput(binding), sha256);
}

export function createSignalingPhaseBindingMaterial(
  ticket: CandidateTicket,
  offerDescription: OfferDescription,
  sha256: Sha256Function,
): SignalingPhaseBindingMaterial {
  const candidateTicketDigest = deriveCandidateTicketDigest(ticket, sha256);
  const sessionScope = buildSessionScope(ticket, candidateTicketDigest);
  const sessionScopeDigest = deriveSessionScopeDigest(sessionScope, sha256);
  const offerDigest = deriveOfferDigest(offerDescription, sha256);
  const signalingBindingDigest = deriveSignalingBindingDigest(
    sessionScopeDigest,
    offerDigest,
    sha256,
  );
  return deepFreeze({
    stage: "pre-answer",
    candidateTicketDigest,
    sessionScope,
    sessionScopeDigest,
    offerDigest,
    signalingBindingDigest,
  });
}

export function createP2pBindingMaterial(
  ticket: CandidateTicket,
  offerDescription: OfferDescription,
  answerDescription: AnswerDescription,
  transportProfile: TransportProfile,
  sha256: Sha256Function,
): P2pBindingMaterial {
  const phase = createSignalingPhaseBindingMaterial(ticket, offerDescription, sha256);
  const answerDigest = deriveAnswerDigest(answerDescription, sha256);
  const transportProfileDigest = deriveTransportProfileDigest(transportProfile, sha256);
  const p2pBindingDigest = deriveFinalBindingDigest(
    phase.sessionScopeDigest,
    phase.offerDigest,
    answerDigest,
    transportProfileDigest,
    sha256,
  );
  return deepFreeze({
    ...phase,
    stage: "final",
    answerDigest,
    transportProfileDigest,
    p2pBindingDigest,
  });
}

export function encodeDigestInputsForExternalHasher(
  ticket: CandidateTicket,
  offerDescription: OfferDescription,
  answerDescription: AnswerDescription,
  transportProfile: TransportProfile,
): Readonly<{
  candidateTicket: Uint8Array;
  offer: Uint8Array;
  answer: Uint8Array;
  transportProfile: Uint8Array;
}> {
  return Object.freeze({
    candidateTicket: encodeCandidateTicketDigestInput(ticket),
    offer: encodeOfferDigestInput(offerDescription),
    answer: encodeAnswerDigestInput(answerDescription),
    transportProfile: encodeTransportProfileDigestInput(transportProfile),
  });
}
