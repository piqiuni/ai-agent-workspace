import { P2P_ROLES, P2P_WIRE_VERSION, type P2pRole } from "./constants.js";
import { deriveCandidateEnvelopeDigest, type Sha256Function } from "./digests.js";
import { P2pContractError } from "./errors.js";
import { parseCandidateDescriptor } from "./ticket.js";
import {
  assertAllowedKeys,
  assertNoSensitiveFields,
  assertRecord,
  childPath,
  deepFreeze,
  fail,
  readEnum,
  readExtensions,
  readHexDigest,
  readInteger,
  readOptionalHexDigest,
  readUuidV4,
  readVersion,
} from "./validation-core.js";
import type {
  CandidateDescriptor,
  CandidateEnvelope,
  CandidateTicket,
  P2pBindingMaterial,
  SignalingPhaseBindingMaterial,
} from "./types.js";

export interface RedactedCandidateEnvelope {
  readonly v: 1;
  readonly p2pSessionId: string;
  readonly senderRole: P2pRole;
  readonly candidateIndex: number;
  readonly component: CandidateDescriptor["component"];
  readonly transport: CandidateDescriptor["transport"];
  readonly addressPresent: true;
  readonly relatedAddressPresent: boolean;
  readonly postAnswerBinding: boolean;
}

export function parseCandidateEnvelope(input: unknown, path = "$"): CandidateEnvelope {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "p2pSessionId",
      "senderRole",
      "sessionScopeDigest",
      "signalingBindingDigest",
      "candidateIndex",
      "candidate",
      "candidateDigest",
    ],
    ["p2pBindingDigest", "extensions"],
    path,
  );
  readVersion(record, "v", path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const senderRole = readEnum(record, "senderRole", P2P_ROLES, path);
  const sessionScopeDigest = readHexDigest(record, "sessionScopeDigest", path);
  const signalingBindingDigest = readHexDigest(record, "signalingBindingDigest", path);
  const p2pBindingDigest = readOptionalHexDigest(record, "p2pBindingDigest", path);
  const candidateIndex = readInteger(record, "candidateIndex", 0, 31, path);
  const candidate = parseCandidateDescriptor(record.candidate, childPath(path, "candidate"));
  const candidateDigest = readHexDigest(record, "candidateDigest", path);
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    p2pSessionId,
    senderRole,
    sessionScopeDigest,
    signalingBindingDigest,
    ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
    candidateIndex,
    candidate,
    candidateDigest,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function verifyCandidateEnvelopeDigest(
  envelope: CandidateEnvelope,
  sha256: Sha256Function,
): void {
  const expected = deriveCandidateEnvelopeDigest(envelope, sha256);
  if (expected !== envelope.candidateDigest) {
    fail(
      "digest_mismatch",
      "Candidate envelope digest does not match its bound candidate fields",
      "$.candidateDigest",
    );
  }
}

export function verifyCandidateEnvelope(
  envelope: CandidateEnvelope,
  material: P2pBindingMaterial | SignalingPhaseBindingMaterial,
  ticket: CandidateTicket,
  sha256: Sha256Function,
): void {
  if (envelope.p2pSessionId !== ticket.p2pSessionId) {
    fail("protocol_invariant", "Candidate belongs to a different P2P session", "$.p2pSessionId");
  }
  if (envelope.sessionScopeDigest !== material.sessionScopeDigest) {
    fail("digest_mismatch", "Candidate session scope does not match", "$.sessionScopeDigest");
  }
  if (envelope.signalingBindingDigest !== material.signalingBindingDigest) {
    fail(
      "digest_mismatch",
      "Candidate signaling binding does not match",
      "$.signalingBindingDigest",
    );
  }
  if (material.stage === "pre-answer") {
    if (envelope.p2pBindingDigest !== undefined) {
      fail(
        "protocol_invariant",
        "Pre-answer candidates cannot reference the final P2P binding",
        "$.p2pBindingDigest",
      );
    }
  } else {
    if (envelope.p2pBindingDigest === undefined) {
      fail(
        "missing_field",
        "Finalized candidates require p2pBindingDigest",
        "$.p2pBindingDigest",
      );
    }
    if (envelope.p2pBindingDigest !== material.p2pBindingDigest) {
      fail("digest_mismatch", "Candidate final binding does not match", "$.p2pBindingDigest");
    }
  }
  if (
    envelope.candidateIndex >= ticket.limits.maxCandidatesPerEnd ||
    envelope.candidateIndex >= ticket.candidatePolicy.maxCandidatesPerEnd
  ) {
    fail(
      "quota_exceeded",
      "Candidate index exceeds the ticket per-end candidate limit",
      "$.candidateIndex",
    );
  }
  if (!ticket.allowedIceProfiles.some((profile) => profile.transport === envelope.candidate.transport)) {
    fail(
      "unsupported_transport_profile",
      "Candidate transport is not allowed by the signed ticket",
      "$.candidate.transport",
    );
  }
  if (envelope.candidate.type === "host" && !ticket.candidatePolicy.gatherHost) {
    fail(
      "protocol_invariant",
      "Signed ticket does not allow host candidates",
      "$.candidate.type",
    );
  }
  if (envelope.candidate.type === "srflx") {
    if (!ticket.candidatePolicy.gatherSrflx) {
      fail(
        "protocol_invariant",
        "Signed ticket does not allow srflx candidates",
        "$.candidate.type",
      );
    }
    const hasSelfHostedStun = ticket.allowedIceProfiles.some(
      (profile) =>
        profile.transport === envelope.candidate.transport &&
        profile.stunMode === "self-hosted" &&
        profile.stunServiceId !== undefined,
    );
    if (!hasSelfHostedStun) {
      fail(
        "protocol_invariant",
        "srflx requires an allowed self-hosted STUN profile",
        "$.candidate.type",
      );
    }
  }
  verifyCandidateEnvelopeDigest(envelope, sha256);
}

export function redactCandidateEnvelope(
  envelope: CandidateEnvelope,
): RedactedCandidateEnvelope {
  return deepFreeze({
    v: envelope.v,
    p2pSessionId: envelope.p2pSessionId,
    senderRole: envelope.senderRole,
    candidateIndex: envelope.candidateIndex,
    component: envelope.candidate.component,
    transport: envelope.candidate.transport,
    addressPresent: true,
    relatedAddressPresent: envelope.candidate.relatedAddress !== undefined,
    postAnswerBinding: envelope.p2pBindingDigest !== undefined,
  });
}

export function assertCandidateTicketBinding(
  envelope: CandidateEnvelope,
  ticket: CandidateTicket,
): void {
  if (envelope.p2pSessionId !== ticket.p2pSessionId) {
    throw new P2pContractError(
      "protocol_invariant",
      "Candidate session does not match the ticket",
      "$.p2pSessionId",
    );
  }
  if (
    envelope.candidateIndex >= ticket.limits.maxCandidatesPerEnd ||
    envelope.candidateIndex >= ticket.candidatePolicy.maxCandidatesPerEnd
  ) {
    fail(
      "quota_exceeded",
      "Candidate index exceeds the ticket limit",
      "$.candidateIndex",
    );
  }
}
