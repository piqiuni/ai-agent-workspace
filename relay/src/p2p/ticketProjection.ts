import {
  P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
  P2P_SIGNALING_MAX_ENVELOPES,
  P2P_SIGNALING_MAX_ENVELOPE_BYTES,
  P2P_SIGNALING_MAX_SESSION_CIPHERTEXT_BYTES,
} from "./constants.js";
import {
  P2PSignalingError,
  assertExactKeys,
  isPlainRecord,
  parseExtensions,
  requireSafeInteger,
  requireString,
  type P2PSignalingEnvelope,
} from "./envelope.js";

const ICE_PROFILE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3}$/;
const STUN_SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_LOGICAL_MESSAGE_BYTES = 512 * 1024;
const MAX_FRAGMENT_COUNT = 16;

export interface P2PSignalingIceProfile {
  readonly id: string;
  readonly transport: "udp";
  readonly stunMode: "none" | "self-hosted";
  readonly stunServiceId?: string;
  readonly turnEnabled: false;
  readonly publicStunEnabled: false;
}

export interface P2PSignalingCandidatePolicy {
  readonly gatherHost: boolean;
  readonly gatherSrflx: boolean;
  readonly gatherRelay: false;
  readonly trickle: true;
  readonly maxCandidatesPerEnd: number;
}

export interface P2PSignalingTicketLimits {
  readonly maxCandidatesPerEnd: number;
  readonly maxSignalingEnvelopes: number;
  readonly maxEnvelopeBytes: number;
  readonly maxTotalCiphertextBytes: number;
  readonly maxLogicalMessageBytes: number;
  readonly maxFragments: number;
}

export interface P2PSignalingTicketProjection {
  readonly allowedIceProfiles: readonly P2PSignalingIceProfile[];
  readonly candidatePolicy: P2PSignalingCandidatePolicy;
  readonly limits: P2PSignalingTicketLimits;
}

function parseIceProfile(input: unknown, path: string): P2PSignalingIceProfile {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_request", `${path} must be an object`);
  }
  assertExactKeys(
    input,
    ["id", "transport", "stunMode", "turnEnabled", "publicStunEnabled"],
    ["stunServiceId", "extensions"],
    path,
  );
  const id = requireString(input.id, `${path}.id`, 3, 128, ICE_PROFILE_ID);
  if (input.transport !== "udp") {
    throw new P2PSignalingError("invalid_request", `${path}.transport must be udp`);
  }
  if (input.turnEnabled !== false || input.publicStunEnabled !== false) {
    throw new P2PSignalingError(
      "invalid_request",
      `${path} must disable TURN and public STUN`,
    );
  }
  if (input.stunMode !== "none" && input.stunMode !== "self-hosted") {
    throw new P2PSignalingError("invalid_request", `${path}.stunMode is invalid`);
  }
  let stunServiceId: string | undefined;
  if (input.stunMode === "self-hosted") {
    if (typeof input.stunServiceId !== "string" || !STUN_SERVICE_ID.test(input.stunServiceId)) {
      throw new P2PSignalingError("invalid_request", `${path}.stunServiceId is required`);
    }
    stunServiceId = input.stunServiceId;
  } else if (input.stunServiceId !== undefined) {
    throw new P2PSignalingError(
      "invalid_request",
      `${path}.stunServiceId is only allowed for self-hosted STUN`,
    );
  }
  void parseExtensions(input.extensions, `${path}.extensions`);
  return Object.freeze({
    id,
    transport: "udp" as const,
    stunMode: input.stunMode,
    ...(stunServiceId === undefined ? {} : { stunServiceId }),
    turnEnabled: false as const,
    publicStunEnabled: false as const,
  });
}

function parseCandidatePolicy(
  input: unknown,
  limits: P2PSignalingTicketLimits,
  profiles: readonly P2PSignalingIceProfile[],
  path: string,
): P2PSignalingCandidatePolicy {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_request", `${path} must be an object`);
  }
  assertExactKeys(
    input,
    ["gatherHost", "gatherSrflx", "gatherRelay", "trickle", "maxCandidatesPerEnd"],
    [],
    path,
  );
  if (
    typeof input.gatherHost !== "boolean" ||
    typeof input.gatherSrflx !== "boolean" ||
    input.gatherRelay !== false ||
    input.trickle !== true ||
    (!input.gatherHost && !input.gatherSrflx)
  ) {
    throw new P2PSignalingError("invalid_request", `${path} violates the candidate policy`);
  }
  if (
    input.gatherSrflx &&
    !profiles.some((profile) => profile.stunMode === "self-hosted")
  ) {
    throw new P2PSignalingError(
      "invalid_request",
      `${path}.gatherSrflx requires a self-hosted STUN profile`,
    );
  }
  const maxCandidatesPerEnd = requireSafeInteger(
    input.maxCandidatesPerEnd,
    `${path}.maxCandidatesPerEnd`,
    1,
    limits.maxCandidatesPerEnd,
  );
  return Object.freeze({
    gatherHost: input.gatherHost,
    gatherSrflx: input.gatherSrflx,
    gatherRelay: false as const,
    trickle: true as const,
    maxCandidatesPerEnd,
  });
}

function parseLimits(input: unknown, path: string): P2PSignalingTicketLimits {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_request", `${path} must be an object`);
  }
  assertExactKeys(
    input,
    [
      "maxCandidatesPerEnd",
      "maxSignalingEnvelopes",
      "maxEnvelopeBytes",
      "maxTotalCiphertextBytes",
      "maxLogicalMessageBytes",
      "maxFragments",
    ],
    [],
    path,
  );
  return Object.freeze({
    maxCandidatesPerEnd: requireSafeInteger(
      input.maxCandidatesPerEnd,
      `${path}.maxCandidatesPerEnd`,
      1,
      P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
    ),
    maxSignalingEnvelopes: requireSafeInteger(
      input.maxSignalingEnvelopes,
      `${path}.maxSignalingEnvelopes`,
      1,
      P2P_SIGNALING_MAX_ENVELOPES,
    ),
    maxEnvelopeBytes: requireSafeInteger(
      input.maxEnvelopeBytes,
      `${path}.maxEnvelopeBytes`,
      1,
      P2P_SIGNALING_MAX_ENVELOPE_BYTES,
    ),
    maxTotalCiphertextBytes: requireSafeInteger(
      input.maxTotalCiphertextBytes,
      `${path}.maxTotalCiphertextBytes`,
      1,
      P2P_SIGNALING_MAX_SESSION_CIPHERTEXT_BYTES,
    ),
    maxLogicalMessageBytes: requireSafeInteger(
      input.maxLogicalMessageBytes,
      `${path}.maxLogicalMessageBytes`,
      1,
      MAX_LOGICAL_MESSAGE_BYTES,
    ),
    maxFragments: requireSafeInteger(
      input.maxFragments,
      `${path}.maxFragments`,
      1,
      MAX_FRAGMENT_COUNT,
    ),
  });
}

export function validateP2PSignalingTicketProjection(
  input: unknown,
): P2PSignalingTicketProjection {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_request", "ticket projection must be an object");
  }
  assertExactKeys(
    input,
    ["allowedIceProfiles", "candidatePolicy", "limits"],
    ["extensions"],
    "ticket",
  );
  void parseExtensions(input.extensions, "ticket.extensions");
  const limits = parseLimits(input.limits, "ticket.limits");
  if (
    !Array.isArray(input.allowedIceProfiles) ||
    input.allowedIceProfiles.length < 1 ||
    input.allowedIceProfiles.length > 4
  ) {
    throw new P2PSignalingError(
      "invalid_request",
      "ticket.allowedIceProfiles must contain 1..4 profiles",
    );
  }
  const profiles = input.allowedIceProfiles.map((profile, index) =>
    parseIceProfile(profile, `ticket.allowedIceProfiles[${index}]`),
  );
  if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) {
    throw new P2PSignalingError("invalid_request", "ticket ICE profile ids must be unique");
  }
  const candidatePolicy = parseCandidatePolicy(
    input.candidatePolicy,
    limits,
    profiles,
    "ticket.candidatePolicy",
  );
  return Object.freeze({
    allowedIceProfiles: Object.freeze(profiles),
    candidatePolicy,
    limits,
  });
}

export function validateEnvelopeAgainstTicket(
  envelope: P2PSignalingEnvelope,
  ticket: P2PSignalingTicketProjection,
  maxCandidatesOverride = P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
): void {
  if (envelope.type === "offer" || envelope.type === "answer") {
    const policy = envelope.webrtcDescription.candidatePolicy;
    if (
      policy.gatherHost !== ticket.candidatePolicy.gatherHost ||
      policy.gatherSrflx !== ticket.candidatePolicy.gatherSrflx ||
      policy.gatherRelay !== ticket.candidatePolicy.gatherRelay ||
      policy.trickle !== ticket.candidatePolicy.trickle ||
      policy.maxCandidatesPerEnd !== ticket.candidatePolicy.maxCandidatesPerEnd
    ) {
      throw new P2PSignalingError(
        "unsupported_profile",
        "candidate policy must exactly match the ticket projection",
      );
    }
  }
  if (envelope.type !== "candidate-batch") return;
  const hasHost = ticket.allowedIceProfiles.some(
    (profile) =>
      profile.transport === "udp" &&
      (profile.stunMode === "none" || profile.stunMode === "self-hosted"),
  );
  const hasSelfHostedStun = ticket.allowedIceProfiles.some(
    (profile) => profile.transport === "udp" && profile.stunMode === "self-hosted",
  );
  const maxCandidates = Math.min(
    ticket.limits.maxCandidatesPerEnd,
    ticket.candidatePolicy.maxCandidatesPerEnd,
    maxCandidatesOverride,
  );
  for (const candidate of envelope.candidates) {
    if (candidate.candidateIndex >= maxCandidates) {
      throw new P2PSignalingError(
        "limit_exceeded",
        "candidateIndex exceeds the ticket candidate limit",
      );
    }
    if (candidate.candidate.transport !== "udp") {
      throw new P2PSignalingError("unsupported_profile", "ticket only allows UDP candidates");
    }
    if (candidate.candidate.type === "host") {
      if (!ticket.candidatePolicy.gatherHost || !hasHost) {
        throw new P2PSignalingError("unsupported_profile", "ticket disallows host candidates");
      }
      continue;
    }
    if (candidate.candidate.type === "srflx") {
      if (!ticket.candidatePolicy.gatherSrflx || !hasSelfHostedStun) {
        throw new P2PSignalingError("unsupported_profile", "ticket disallows srflx candidates");
      }
      continue;
    }
    if (candidate.candidate.type !== "prflx") {
      throw new P2PSignalingError("unsupported_profile", "ticket only allows host/srflx/prflx");
    }
    if (!ticket.allowedIceProfiles.some((profile) => profile.transport === "udp")) {
      throw new P2PSignalingError("unsupported_profile", "ticket has no UDP profile for prflx");
    }
  }
}
