import {
  CLOSE_REASONS,
  MAX_CANDIDATES_PER_END,
  P2P_ROLES,
  P2P_WIRE_VERSION,
  SIGNALING_MESSAGE_TYPES,
  TICKET_TTL_MS,
} from "./constants.js";
import { canonicalJsonBytes } from "./canonical.js";
import {
  deriveAnswerDigest,
  deriveCommitTokenDigest,
  deriveOfferDigest,
  type Sha256Function,
} from "./digests.js";
import { P2pContractError } from "./errors.js";
import {
  assertCandidatePolicyMatchesTicket,
  parseAnswerDescription,
  parseOfferDescription,
} from "./ticket.js";
import { parseCandidateEnvelope, verifyCandidateEnvelope } from "./candidate.js";
import {
  assertAllowedKeys,
  assertHexDigestString,
  assertNoSensitiveFields,
  assertRecord,
  childPath,
  deepFreeze,
  fail,
  readArray,
  readEnum,
  readExtensions,
  readHexDigest,
  readInteger,
  readOptionalHexDigest,
  readString,
  readUuidV4,
  readVersion,
  type SensitiveFieldAllowance,
} from "./validation-core.js";
import type {
  AnswerSignalingEnvelope,
  CandidateEnvelope,
  CandidateTicket,
  CloseSignalingEnvelope,
  ConfirmSignalingEnvelope,
  EndOfCandidatesSignalingEnvelope,
  OfferSignalingEnvelope,
  P2pBindingMaterial,
  Sha256Hex,
  SignalingEnvelope,
  SignalingPhaseBindingMaterial,
} from "./types.js";

export type SignalingReplayClassification = "fresh" | "idempotent";

interface ParsedBase {
  readonly p2pSessionId: string;
  readonly senderRole: "mobile" | "gateway";
  readonly seq: number;
  readonly nonce: string;
  readonly sentAt: number;
  readonly expiresAt: number;
  readonly sessionScopeDigest: string;
  readonly signalingBindingDigest: string;
}

function sensitiveAllowances(
  input: unknown,
  path: string,
): readonly SensitiveFieldAllowance[] {
  const allowances: SensitiveFieldAllowance[] = [];
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const type = (input as Record<string, unknown>).type;
    if (type === "offer" || type === "answer") {
      allowances.push({
        path: childPath(childPath(path, "webrtcDescription"), "icePassword"),
        kind: "ice-password",
      });
    } else if (type === "confirm") {
      allowances.push({
        path: childPath(path, "commitTokenDigest"),
        kind: "sha256",
      });
    }
  }
  return allowances;
}

function parseBase(record: Record<string, unknown>, path: string): ParsedBase {
  readVersion(record, "v", path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const senderRole = readEnum(record, "senderRole", P2P_ROLES, path);
  const seq = readInteger(record, "seq", 1, Number.MAX_SAFE_INTEGER, path);
  const nonce = readHexDigest(record, "nonce", path, { nonZero: true });
  const sentAt = readInteger(record, "sentAt", 0, Number.MAX_SAFE_INTEGER, path);
  const expiresAt = readInteger(record, "expiresAt", 1, Number.MAX_SAFE_INTEGER, path);
  if (expiresAt <= sentAt) {
    fail("protocol_invariant", "expiresAt must be after sentAt", childPath(path, "expiresAt"));
  }
  if (expiresAt - sentAt > TICKET_TTL_MS) {
    fail("out_of_range", "Signaling envelope TTL cannot exceed the ticket TTL", childPath(path, "expiresAt"));
  }
  const sessionScopeDigest = readHexDigest(record, "sessionScopeDigest", path);
  const signalingBindingDigest = readHexDigest(record, "signalingBindingDigest", path);
  return {
    p2pSessionId,
    senderRole,
    seq,
    nonce,
    sentAt,
    expiresAt,
    sessionScopeDigest,
    signalingBindingDigest,
  };
}

function parseOfferEnvelope(
  record: Record<string, unknown>,
  path: string,
  base: ParsedBase,
  extensions: ReturnType<typeof readExtensions>,
): OfferSignalingEnvelope {
  if (base.senderRole !== "mobile") {
    fail("role_mismatch", "Only mobile may send the offer", childPath(path, "senderRole"));
  }
  if (base.seq !== 1) {
    fail("sequence_out_of_order", "The mobile offer must use seq 1", childPath(path, "seq"));
  }
  const offerDigest = readHexDigest(record, "offerDigest", path);
  const webrtcDescription = parseOfferDescription(
    record.webrtcDescription,
    childPath(path, "webrtcDescription"),
  );
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    type: "offer",
    ...base,
    offerDigest,
    webrtcDescription,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function parseAnswerEnvelope(
  record: Record<string, unknown>,
  path: string,
  base: ParsedBase,
  extensions: ReturnType<typeof readExtensions>,
): AnswerSignalingEnvelope {
  if (base.senderRole !== "gateway") {
    fail("role_mismatch", "Only Gateway may send the answer", childPath(path, "senderRole"));
  }
  const answerDigest = readHexDigest(record, "answerDigest", path);
  const transportProfileDigest = readHexDigest(record, "transportProfileDigest", path);
  const p2pBindingDigest = readHexDigest(record, "p2pBindingDigest", path);
  const webrtcDescription = parseAnswerDescription(
    record.webrtcDescription,
    childPath(path, "webrtcDescription"),
  );
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    type: "answer",
    ...base,
    answerDigest,
    transportProfileDigest,
    p2pBindingDigest,
    webrtcDescription,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function validateCandidateBatchConsistency(
  candidates: readonly CandidateEnvelope[],
  base: ParsedBase,
  p2pBindingDigest: string | undefined,
  path: string,
): void {
  const seen = new Set<number>();
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) continue;
    const itemPath = childPath(path, index);
    if (
      candidate.p2pSessionId !== base.p2pSessionId ||
      candidate.senderRole !== base.senderRole ||
      candidate.sessionScopeDigest !== base.sessionScopeDigest ||
      candidate.signalingBindingDigest !== base.signalingBindingDigest ||
      candidate.p2pBindingDigest !== p2pBindingDigest
    ) {
      fail("digest_mismatch", "Candidate bindings must match its batch envelope", itemPath);
    }
    if (seen.has(candidate.candidateIndex)) {
      fail("protocol_invariant", "Duplicate candidateIndex in candidate-batch", itemPath);
    }
    seen.add(candidate.candidateIndex);
  }
}

export function parseSignalingEnvelope(input: unknown, path = "$"): SignalingEnvelope {
  const record = assertRecord(input, path);
  assertNoSensitiveFields(input, sensitiveAllowances(input, path), path);
  const type = readEnum(record, "type", SIGNALING_MESSAGE_TYPES, path);
  const baseKeys = [
    "v",
    "type",
    "p2pSessionId",
    "senderRole",
    "seq",
    "nonce",
    "sentAt",
    "expiresAt",
    "sessionScopeDigest",
    "signalingBindingDigest",
  ];

  if (type === "offer") {
    assertAllowedKeys(
      record,
      [...baseKeys, "offerDigest", "webrtcDescription"],
      ["extensions"],
      path,
    );
  } else if (type === "answer") {
    assertAllowedKeys(
      record,
      [
        ...baseKeys,
        "answerDigest",
        "transportProfileDigest",
        "p2pBindingDigest",
        "webrtcDescription",
      ],
      ["extensions"],
      path,
    );
  } else if (type === "candidate-batch") {
    assertAllowedKeys(record, [...baseKeys, "candidates"], ["p2pBindingDigest", "extensions"], path);
  } else if (type === "end-of-candidates") {
    assertAllowedKeys(record, [...baseKeys, "candidateCount"], ["p2pBindingDigest", "extensions"], path);
  } else if (type === "close") {
    assertAllowedKeys(record, [...baseKeys, "reason"], ["p2pBindingDigest", "extensions"], path);
  } else {
    assertAllowedKeys(
      record,
      [...baseKeys, "p2pBindingDigest", "connectionEpoch", "commitTokenDigest"],
      ["extensions"],
      path,
    );
  }

  const base = parseBase(record, path);
  const extensions = readExtensions(record, path);
  if (type === "offer") return parseOfferEnvelope(record, path, base, extensions);
  if (type === "answer") return parseAnswerEnvelope(record, path, base, extensions);

  const p2pBindingDigest = readOptionalHexDigest(record, "p2pBindingDigest", path);
  if (type === "candidate-batch") {
    const candidates = readArray(record, "candidates", 1, MAX_CANDIDATES_PER_END, path).map(
      (item, index) =>
        parseCandidateEnvelope(item, childPath(childPath(path, "candidates"), index)),
    );
    validateCandidateBatchConsistency(
      candidates,
      base,
      p2pBindingDigest,
      childPath(path, "candidates"),
    );
    return deepFreeze({
      v: P2P_WIRE_VERSION,
      type,
      ...base,
      ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
      candidates: Object.freeze(candidates),
      ...(extensions === undefined ? {} : { extensions }),
    });
  }
  if (type === "end-of-candidates") {
    const candidateCount = readInteger(record, "candidateCount", 0, MAX_CANDIDATES_PER_END, path);
    return deepFreeze({
      v: P2P_WIRE_VERSION,
      type,
      ...base,
      ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
      candidateCount,
      ...(extensions === undefined ? {} : { extensions }),
    });
  }
  if (type === "close") {
    const reason = readEnum(record, "reason", CLOSE_REASONS, path);
    return deepFreeze({
      v: P2P_WIRE_VERSION,
      type,
      ...base,
      ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
      reason,
      ...(extensions === undefined ? {} : { extensions }),
    });
  }
  if (p2pBindingDigest === undefined) {
    fail("missing_field", "confirm requires p2pBindingDigest", childPath(path, "p2pBindingDigest"));
  }
  const connectionEpoch = readInteger(record, "connectionEpoch", 1, Number.MAX_SAFE_INTEGER, path);
  const commitTokenDigest = readHexDigest(record, "commitTokenDigest", path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    type: "confirm",
    ...base,
    p2pBindingDigest,
    connectionEpoch,
    commitTokenDigest,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

export function canonicalSignalingEnvelopeBytes(envelope: SignalingEnvelope): Uint8Array {
  return canonicalJsonBytes(envelope);
}

export function classifySignalingReplay(
  previous: SignalingEnvelope,
  incoming: SignalingEnvelope,
): SignalingReplayClassification {
  if (previous.p2pSessionId !== incoming.p2pSessionId) return "fresh";
  if (previous.senderRole === incoming.senderRole) {
    if (previous.seq === incoming.seq) {
      if (previous.nonce !== incoming.nonce) {
        fail("replay_conflict", "Same role/seq was reused with a different nonce", "$.seq");
      }
      const left = canonicalSignalingEnvelopeBytes(previous);
      const right = canonicalSignalingEnvelopeBytes(incoming);
      if (left.length !== right.length || left.some((byte, index) => byte !== right[index])) {
        fail("replay_conflict", "Same role/seq/nonce was reused with different content", "$.seq");
      }
      return "idempotent";
    }
    if (incoming.nonce === previous.nonce) {
      fail("nonce_reuse", "Signaling nonce was reused for another sequence", "$.nonce");
    }
    if (incoming.seq <= previous.seq) {
      fail("sequence_out_of_order", "Signaling sequence must increase monotonically", "$.seq");
    }
    return "fresh";
  }
  if (previous.nonce === incoming.nonce) {
    fail("replay_conflict", "Signaling nonce was replayed across roles", "$.nonce");
  }
  return "fresh";
}

export function assertNextSignalingSequence(
  previousSeq: number | undefined,
  envelope: SignalingEnvelope,
): void {
  const expected = previousSeq === undefined ? 1 : previousSeq + 1;
  if (envelope.seq !== expected) {
    fail(
      "sequence_out_of_order",
      `Expected signaling seq ${expected}, received ${envelope.seq}`,
      "$.seq",
    );
  }
}

export function assertSignalingQuota(
  ticket: CandidateTicket,
  envelopeCount: number,
  cumulativeCiphertextBytes: number,
  perRoleCandidateCounts: { readonly mobile: number; readonly gateway: number } = {
    mobile: 0,
    gateway: 0,
  },
): void {
  if (envelopeCount > ticket.limits.maxSignalingEnvelopes) {
    fail("quota_exceeded", "Signaling envelope limit exceeded", "$");
  }
  if (cumulativeCiphertextBytes > ticket.limits.maxTotalCiphertextBytes) {
    fail("quota_exceeded", "Cumulative signaling ciphertext limit exceeded", "$");
  }
  if (
    perRoleCandidateCounts.mobile > ticket.limits.maxCandidatesPerEnd ||
    perRoleCandidateCounts.gateway > ticket.limits.maxCandidatesPerEnd ||
    perRoleCandidateCounts.mobile > ticket.candidatePolicy.maxCandidatesPerEnd ||
    perRoleCandidateCounts.gateway > ticket.candidatePolicy.maxCandidatesPerEnd
  ) {
    fail("quota_exceeded", "Candidate limit exceeded", "$");
  }
}

export interface ConfirmVerificationExpectation {
  readonly writeFenceGeneration?: number;
  readonly expectedCommitTokenDigest?: Sha256Hex;
}

export function verifySignalingEnvelope(
  envelope: SignalingEnvelope,
  material: P2pBindingMaterial | SignalingPhaseBindingMaterial,
  ticket: CandidateTicket,
  sha256: Sha256Function,
  nowMs: number,
  options: ConfirmVerificationExpectation = {},
): void {
  if (material.stage !== "pre-answer" && material.stage !== "final") {
    fail("protocol_invariant", "Unknown P2P binding material stage", "$");
  }
  const ticketActive = nowMs >= ticket.issuedAt && nowMs < ticket.expiresAt;
  if (!ticketActive) {
    fail("ticket_expired", "Candidate ticket is not active at the verification time", "$");
  }
  if (envelope.p2pSessionId !== ticket.p2pSessionId) {
    fail("protocol_invariant", "Signaling envelope belongs to another session", "$.p2pSessionId");
  }
  if (envelope.sessionScopeDigest !== material.sessionScopeDigest) {
    fail("digest_mismatch", "Session scope digest does not match", "$.sessionScopeDigest");
  }
  if (envelope.signalingBindingDigest !== material.signalingBindingDigest) {
    fail(
      "digest_mismatch",
      "Signaling binding digest does not match",
      "$.signalingBindingDigest",
    );
  }
  if (envelope.sentAt < ticket.issuedAt || envelope.expiresAt > ticket.expiresAt) {
    fail("ticket_expired", "Signaling envelope window exceeds the ticket window", "$");
  }
  if (nowMs < envelope.sentAt) fail("future_dated", "Signaling envelope is not active yet", "$.sentAt");
  if (nowMs >= envelope.expiresAt) fail("expired", "Signaling envelope has expired", "$.expiresAt");

  if (envelope.type === "offer") {
    if (envelope.offerDigest !== material.offerDigest) {
      fail("digest_mismatch", "Offer digest does not match", "$.offerDigest");
    }
    const computed = deriveOfferDigest(envelope.webrtcDescription, sha256);
    if (computed !== envelope.offerDigest) {
      fail("digest_mismatch", "Offer description was tampered", "$.webrtcDescription");
    }
    assertCandidatePolicyMatchesTicket(
      envelope.webrtcDescription.candidatePolicy,
      ticket,
      "$.webrtcDescription.candidatePolicy",
    );
    return;
  }

  if (envelope.type === "answer") {
    if (material.stage !== "final") {
      fail("digest_mismatch", "Answer cannot be verified before final binding material exists", "$");
    }
    if (
      envelope.answerDigest !== material.answerDigest ||
      envelope.transportProfileDigest !== material.transportProfileDigest ||
      envelope.p2pBindingDigest !== material.p2pBindingDigest
    ) {
      fail("digest_mismatch", "Answer binding references do not match", "$");
    }
    const computed = deriveAnswerDigest(envelope.webrtcDescription, sha256);
    if (computed !== envelope.answerDigest) {
      fail("digest_mismatch", "Answer description was tampered", "$.webrtcDescription");
    }
    assertCandidatePolicyMatchesTicket(
      envelope.webrtcDescription.candidatePolicy,
      ticket,
      "$.webrtcDescription.candidatePolicy",
    );
    return;
  }

  if (
    envelope.type === "candidate-batch" ||
    envelope.type === "end-of-candidates" ||
    envelope.type === "close"
  ) {
    if (material.stage === "final") {
      if (envelope.p2pBindingDigest === undefined) {
        fail(
          "missing_field",
          `${envelope.type} after Answer requires p2pBindingDigest`,
          "$.p2pBindingDigest",
        );
      }
      if (envelope.p2pBindingDigest !== material.p2pBindingDigest) {
        fail("digest_mismatch", "Final P2P binding digest does not match", "$.p2pBindingDigest");
      }
    } else if (envelope.p2pBindingDigest !== undefined) {
      fail(
        "protocol_invariant",
        `${envelope.type} before Answer cannot reference final p2pBindingDigest`,
        "$.p2pBindingDigest",
      );
    }
  }

  if (envelope.type === "candidate-batch") {
    for (const candidate of envelope.candidates) {
      verifyCandidateEnvelope(candidate, material, ticket, sha256);
    }
    return;
  }
  if (envelope.type === "end-of-candidates") {
    if (
      envelope.candidateCount > ticket.limits.maxCandidatesPerEnd ||
      envelope.candidateCount > ticket.candidatePolicy.maxCandidatesPerEnd
    ) {
      fail("quota_exceeded", "Candidate count exceeds the ticket limit", "$.candidateCount");
    }
    return;
  }
  if (envelope.type === "close") return;

  if (material.stage !== "final") {
    fail("digest_mismatch", "Confirm requires finalized binding material", "$.p2pBindingDigest");
  }
  const hasWriteFence = options.writeFenceGeneration !== undefined;
  const hasExpectedCommitDigest = options.expectedCommitTokenDigest !== undefined;
  if (!hasWriteFence && !hasExpectedCommitDigest) {
    fail(
      "missing_field",
      "Confirm verification requires writeFenceGeneration or expectedCommitTokenDigest",
      "$",
    );
  }
  let expectedCommitDigest =
    options.expectedCommitTokenDigest === undefined
      ? undefined
      : assertHexDigestString(
          options.expectedCommitTokenDigest,
          "$.expectedCommitTokenDigest",
          "expectedCommitTokenDigest",
        );
  if (options.writeFenceGeneration !== undefined) {
    const fence = options.writeFenceGeneration;
    if (typeof fence !== "number" || !Number.isSafeInteger(fence) || fence < 0) {
      fail(
        "out_of_range",
        "writeFenceGeneration must be a non-negative safe integer",
        "$.writeFenceGeneration",
      );
    }
    const derivedCommitDigest = deriveCommitTokenDigest(
      {
        p2pSessionId: envelope.p2pSessionId,
        connectionEpoch: envelope.connectionEpoch,
        routeGeneration: ticket.routeGeneration,
        p2pBindingDigest: envelope.p2pBindingDigest,
        writeFenceGeneration: fence,
      },
      sha256,
    );
    if (expectedCommitDigest !== undefined && expectedCommitDigest !== derivedCommitDigest) {
      fail(
        "digest_mismatch",
        "writeFenceGeneration and expectedCommitTokenDigest disagree",
        "$.expectedCommitTokenDigest",
      );
    }
    expectedCommitDigest = derivedCommitDigest;
  }
  if (expectedCommitDigest === undefined || envelope.commitTokenDigest !== expectedCommitDigest) {
    fail("digest_mismatch", "Commit token digest does not match", "$.commitTokenDigest");
  }
}

export interface RedactedSignalingEnvelope {
  readonly v: 1;
  readonly type: SignalingEnvelope["type"];
  readonly p2pSessionId: string;
  readonly senderRole: SignalingEnvelope["senderRole"];
  readonly seq: number;
  readonly candidateCount: number;
  readonly descriptionRedacted: boolean;
  readonly postAnswerBinding: boolean;
}

export function redactSignalingEnvelope(envelope: SignalingEnvelope): RedactedSignalingEnvelope {
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    type: envelope.type,
    p2pSessionId: envelope.p2pSessionId,
    senderRole: envelope.senderRole,
    seq: envelope.seq,
    candidateCount: envelope.type === "candidate-batch" ? envelope.candidates.length : 0,
    descriptionRedacted: envelope.type === "offer" || envelope.type === "answer",
    postAnswerBinding: "p2pBindingDigest" in envelope && envelope.p2pBindingDigest !== undefined,
  });
}

export function formatSignalingEnvelopeError(envelope: SignalingEnvelope): string {
  return `${envelope.type}:${envelope.senderRole}:${envelope.seq}:${envelope.p2pSessionId}`;
}

export function assertExactEnvelopeBytesLimit(
  bytes: Uint8Array,
  ticket: CandidateTicket,
  path = "$",
): void {
  if (bytes.length > ticket.limits.maxEnvelopeBytes) {
    throw new P2pContractError(
      "quota_exceeded",
      "Signaling envelope exceeds the ticket byte limit",
      path,
    );
  }
}

export function parseSignalingType(input: unknown, path = "$"): SignalingEnvelope["type"] {
  const record = assertRecord(input, path);
  return readEnum(record, "type", SIGNALING_MESSAGE_TYPES, path);
}

export function parseSignalingNonce(input: unknown, path = "$"): string {
  const record = assertRecord(input, path);
  return readString(record, "nonce", path, {
    minChars: 64,
    maxChars: 64,
    pattern: /^[0-9a-f]{64}$/,
  });
}
