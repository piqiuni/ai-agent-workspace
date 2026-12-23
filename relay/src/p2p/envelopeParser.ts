import {
  P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
  P2P_SIGNALING_MAX_ENVELOPE_BYTES,
  P2P_SIGNALING_MAX_ENVELOPES,
  P2P_SIGNALING_SESSION_TTL_MS,
  P2P_SIGNALING_VERSION,
  type P2PRole,
  type P2PSignalingType,
} from "./constants.js";
import {
  canonicalJsonBytes,
  deriveAnswerDigest,
  deriveCandidateEnvelopeDigest,
  deriveOfferDigest,
  sha256Hex,
} from "./digestEncoding.js";
import {
  BASE_KEYS,
  CANDIDATE_ADDRESS,
  CLOSE_REASONS,
  DTLS_FINGERPRINT,
  FOUNDATION,
  ICE_PASSWORD,
  ICE_UFRAG,
  P2PSignalingError,
  assertExactKeys,
  isP2PRole,
  isPlainRecord,
  parseExtensions,
  requireDigest,
  requireNonZeroDigest,
  requireOptionalDigest,
  requireSafeInteger,
  requireString,
  requireUuid,
  signalingDigestsEqual,
  type AnswerDescription,
  type CandidateDescriptor,
  type CandidateEnvelope,
  type CandidatePolicyDescription,
  type DtlsFingerprint,
  type EnvelopeBase,
  type OfferDescription,
  type ParsedSignalingEnvelope,
  type P2PSignalingEnvelope,
} from "./envelope.js";

function parseFingerprints(input: unknown, path: string): readonly DtlsFingerprint[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 4) {
    throw new P2PSignalingError("invalid_envelope", `${path} must contain 1..4 fingerprints`);
  }
  const seen = new Set<string>();
  const output = input.map((item, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isPlainRecord(item)) {
      throw new P2PSignalingError("invalid_envelope", `${itemPath} must be an object`);
    }
    assertExactKeys(item, ["algorithm", "value"], [], itemPath);
    if (item.algorithm !== "sha-256") {
      throw new P2PSignalingError("invalid_envelope", `${itemPath}.algorithm is unsupported`);
    }
    const value = requireString(item.value, `${itemPath}.value`, 95, 95, DTLS_FINGERPRINT);
    if (seen.has(value)) {
      throw new P2PSignalingError("invalid_envelope", `${itemPath}.value must be unique`);
    }
    seen.add(value);
    return Object.freeze({ algorithm: "sha-256" as const, value });
  });
  return Object.freeze(output);
}

function parseCandidatePolicy(input: unknown, path: string): CandidatePolicyDescription {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_envelope", `${path} must be an object`);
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
    throw new P2PSignalingError("invalid_envelope", `${path} is invalid`);
  }
  return Object.freeze({
    gatherHost: input.gatherHost,
    gatherSrflx: input.gatherSrflx,
    gatherRelay: false as const,
    trickle: true as const,
    maxCandidatesPerEnd: requireSafeInteger(
      input.maxCandidatesPerEnd,
      `${path}.maxCandidatesPerEnd`,
      1,
      P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
    ),
  });
}

function parseDescription(
  input: unknown,
  expected: "offer" | "answer",
  path: string,
): OfferDescription | AnswerDescription {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_envelope", `${path} must be an object`);
  }
  assertExactKeys(
    input,
    [
      "descriptionType",
      "sdp",
      "iceUfrag",
      "icePassword",
      "dtlsRole",
      "dtlsFingerprints",
      "candidatePolicy",
    ],
    [],
    path,
  );
  if (input.descriptionType !== expected) {
    throw new P2PSignalingError("invalid_envelope", `${path}.descriptionType is invalid`);
  }
  const sdp = requireString(input.sdp, `${path}.sdp`, 1, 48 * 1024, undefined, true);
  if (sdp.includes("\0") || Buffer.byteLength(sdp, "utf8") > 48 * 1024) {
    throw new P2PSignalingError("invalid_envelope", `${path}.sdp is invalid`);
  }
  const iceUfrag = requireString(input.iceUfrag, `${path}.iceUfrag`, 4, 64, ICE_UFRAG);
  const icePassword = requireString(
    input.icePassword,
    `${path}.icePassword`,
    16,
    64,
    ICE_PASSWORD,
  );
  if (expected === "offer") {
    if (input.dtlsRole !== "actpass") {
      throw new P2PSignalingError("invalid_envelope", `${path}.dtlsRole is invalid`);
    }
    return Object.freeze({
      descriptionType: "offer" as const,
      sdp,
      iceUfrag,
      icePassword,
      dtlsRole: "actpass" as const,
      dtlsFingerprints: parseFingerprints(input.dtlsFingerprints, `${path}.dtlsFingerprints`),
      candidatePolicy: parseCandidatePolicy(input.candidatePolicy, `${path}.candidatePolicy`),
    });
  }
  if (input.dtlsRole !== "active" && input.dtlsRole !== "passive") {
    throw new P2PSignalingError("invalid_envelope", `${path}.dtlsRole is invalid`);
  }
  return Object.freeze({
    descriptionType: "answer" as const,
    sdp,
    iceUfrag,
    icePassword,
    dtlsRole: input.dtlsRole,
    dtlsFingerprints: parseFingerprints(input.dtlsFingerprints, `${path}.dtlsFingerprints`),
    candidatePolicy: parseCandidatePolicy(input.candidatePolicy, `${path}.candidatePolicy`),
  });
}

function parseCandidateDescriptor(input: unknown, path: string): CandidateDescriptor {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_envelope", `${path} must be an object`);
  }
  assertExactKeys(
    input,
    ["foundation", "component", "transport", "address", "port", "priority", "type"],
    ["relatedAddress", "relatedPort"],
    path,
  );
  const foundation = requireString(input.foundation, `${path}.foundation`, 1, 32, FOUNDATION);
  if (input.component !== "rtp" && input.component !== "rtcp") {
    throw new P2PSignalingError("invalid_envelope", `${path}.component is invalid`);
  }
  if (input.transport !== "udp" && input.transport !== "tcp") {
    throw new P2PSignalingError("invalid_envelope", `${path}.transport is invalid`);
  }
  const address = requireString(input.address, `${path}.address`, 1, 253, CANDIDATE_ADDRESS);
  const port = requireSafeInteger(input.port, `${path}.port`, 1, 65_535);
  const priority = requireSafeInteger(input.priority, `${path}.priority`, 0, 0x7fff_ffff);
  if (input.type !== "host" && input.type !== "srflx" && input.type !== "prflx") {
    throw new P2PSignalingError("invalid_envelope", `${path}.type is unsupported`);
  }
  const relatedAddress =
    input.relatedAddress === undefined
      ? undefined
      : requireString(input.relatedAddress, `${path}.relatedAddress`, 1, 253, CANDIDATE_ADDRESS);
  const relatedPort =
    input.relatedPort === undefined
      ? undefined
      : requireSafeInteger(input.relatedPort, `${path}.relatedPort`, 1, 65_535);
  const hasRelated = relatedAddress !== undefined || relatedPort !== undefined;
  if ((relatedAddress === undefined) !== (relatedPort === undefined)) {
    throw new P2PSignalingError(
      "invalid_envelope",
      `${path} relatedAddress and relatedPort must appear together`,
    );
  }
  if ((input.type === "host" && hasRelated) || (input.type !== "host" && !hasRelated)) {
    throw new P2PSignalingError("invalid_envelope", `${path} related address policy is invalid`);
  }
  return Object.freeze({
    foundation,
    component: input.component,
    transport: input.transport,
    address,
    port,
    priority,
    type: input.type,
    ...(relatedAddress === undefined ? {} : { relatedAddress }),
    ...(relatedPort === undefined ? {} : { relatedPort }),
  });
}

function parseCandidateEnvelope(input: unknown, path: string): CandidateEnvelope {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_envelope", `${path} must be an object`);
  }
  assertExactKeys(
    input,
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
  if (input.v !== P2P_SIGNALING_VERSION || !isP2PRole(input.senderRole)) {
    throw new P2PSignalingError("invalid_envelope", `${path} version or role is invalid`);
  }
  const p2pSessionId = requireUuid(input.p2pSessionId, `${path}.p2pSessionId`);
  const sessionScopeDigest = requireDigest(input.sessionScopeDigest, `${path}.sessionScopeDigest`);
  const signalingBindingDigest = requireDigest(
    input.signalingBindingDigest,
    `${path}.signalingBindingDigest`,
  );
  const p2pBindingDigest = requireOptionalDigest(input, "p2pBindingDigest");
  const candidateIndex = requireSafeInteger(
    input.candidateIndex,
    `${path}.candidateIndex`,
    0,
    P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE - 1,
  );
  const candidate = parseCandidateDescriptor(input.candidate, `${path}.candidate`);
  const candidateDigest = requireDigest(input.candidateDigest, `${path}.candidateDigest`);
  const extensions = parseExtensions(input.extensions, `${path}.extensions`);
  const computed = deriveCandidateEnvelopeDigest({
    v: 1,
    p2pSessionId,
    senderRole: input.senderRole,
    sessionScopeDigest,
    signalingBindingDigest,
    ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
    candidateIndex,
    candidate,
  });
  if (!signalingDigestsEqual(computed, candidateDigest)) {
    throw new P2PSignalingError("digest_mismatch", `${path}.candidateDigest does not match`);
  }
  return Object.freeze({
    v: P2P_SIGNALING_VERSION,
    p2pSessionId,
    senderRole: input.senderRole,
    sessionScopeDigest,
    signalingBindingDigest,
    ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
    candidateIndex,
    candidate,
    candidateDigest,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function parseBase(input: Record<string, unknown>): EnvelopeBase {
  if (input.v !== P2P_SIGNALING_VERSION || !isP2PRole(input.senderRole)) {
    throw new P2PSignalingError("invalid_envelope", "envelope version or senderRole is invalid");
  }
  const sentAt = requireSafeInteger(input.sentAt, "envelope.sentAt", 0);
  const expiresAt = requireSafeInteger(input.expiresAt, "envelope.expiresAt", 1);
  if (expiresAt <= sentAt || expiresAt - sentAt > P2P_SIGNALING_SESSION_TTL_MS) {
    throw new P2PSignalingError("invalid_envelope", "envelope time window is invalid");
  }
  const extensions = parseExtensions(input.extensions, "envelope.extensions");
  return Object.freeze({
    v: P2P_SIGNALING_VERSION,
    p2pSessionId: requireUuid(input.p2pSessionId, "envelope.p2pSessionId"),
    senderRole: input.senderRole,
    seq: requireSafeInteger(input.seq, "envelope.seq", 1, P2P_SIGNALING_MAX_ENVELOPES),
    nonce: requireNonZeroDigest(input.nonce, "envelope.nonce"),
    sentAt,
    expiresAt,
    sessionScopeDigest: requireDigest(input.sessionScopeDigest, "envelope.sessionScopeDigest"),
    signalingBindingDigest: requireDigest(
      input.signalingBindingDigest,
      "envelope.signalingBindingDigest",
    ),
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function assertCandidateBatchConsistency(
  candidates: readonly CandidateEnvelope[],
  base: EnvelopeBase,
  p2pBindingDigest: string | undefined,
): void {
  const seen = new Set<number>();
  for (const candidate of candidates) {
    if (
      candidate.p2pSessionId !== base.p2pSessionId ||
      candidate.senderRole !== base.senderRole ||
      candidate.sessionScopeDigest !== base.sessionScopeDigest ||
      candidate.signalingBindingDigest !== base.signalingBindingDigest ||
      candidate.p2pBindingDigest !== p2pBindingDigest
    ) {
      throw new P2PSignalingError("digest_mismatch", "candidate binding does not match its batch");
    }
    if (seen.has(candidate.candidateIndex)) {
      throw new P2PSignalingError("invalid_envelope", "duplicate candidateIndex in batch");
    }
    seen.add(candidate.candidateIndex);
  }
}

function parseType(value: unknown): P2PSignalingType {
  if (
    value !== "offer" &&
    value !== "answer" &&
    value !== "candidate-batch" &&
    value !== "end-of-candidates" &&
    value !== "close" &&
    value !== "confirm"
  ) {
    throw new P2PSignalingError("invalid_envelope", "envelope.type is unsupported");
  }
  return value;
}

export function parseP2PSignalingEnvelope(input: unknown): ParsedSignalingEnvelope {
  if (!isPlainRecord(input)) {
    throw new P2PSignalingError("invalid_envelope", "signaling envelope must be a plain object");
  }
  const type = parseType(input.type);
  if (type === "offer") {
    assertExactKeys(
      input,
      [...BASE_KEYS, "offerDigest", "webrtcDescription"],
      ["extensions"],
      "envelope",
    );
  } else if (type === "answer") {
    assertExactKeys(
      input,
      [
        ...BASE_KEYS,
        "answerDigest",
        "transportProfileDigest",
        "p2pBindingDigest",
        "webrtcDescription",
      ],
      ["extensions"],
      "envelope",
    );
  } else if (type === "candidate-batch") {
    assertExactKeys(
      input,
      [...BASE_KEYS, "candidates"],
      ["p2pBindingDigest", "extensions"],
      "envelope",
    );
  } else if (type === "end-of-candidates") {
    assertExactKeys(
      input,
      [...BASE_KEYS, "candidateCount"],
      ["p2pBindingDigest", "extensions"],
      "envelope",
    );
  } else if (type === "close") {
    assertExactKeys(
      input,
      [...BASE_KEYS, "reason"],
      ["p2pBindingDigest", "extensions"],
      "envelope",
    );
  } else {
    assertExactKeys(
      input,
      [...BASE_KEYS, "p2pBindingDigest", "connectionEpoch", "commitTokenDigest"],
      ["extensions"],
      "envelope",
    );
  }
  const base = parseBase(input);
  let envelope: P2PSignalingEnvelope;
  if (type === "offer") {
    const webrtcDescription = parseDescription(
      input.webrtcDescription,
      "offer",
      "envelope.webrtcDescription",
    ) as OfferDescription;
    const offerDigest = requireDigest(input.offerDigest, "envelope.offerDigest");
    if (!signalingDigestsEqual(deriveOfferDigest(webrtcDescription), offerDigest)) {
      throw new P2PSignalingError("digest_mismatch", "offer description was tampered");
    }
    envelope = Object.freeze({
      ...base,
      type: "offer",
      offerDigest,
      webrtcDescription,
    });
  } else if (type === "answer") {
    const webrtcDescription = parseDescription(
      input.webrtcDescription,
      "answer",
      "envelope.webrtcDescription",
    ) as AnswerDescription;
    const answerDigest = requireDigest(input.answerDigest, "envelope.answerDigest");
    if (!signalingDigestsEqual(deriveAnswerDigest(webrtcDescription), answerDigest)) {
      throw new P2PSignalingError("digest_mismatch", "answer description was tampered");
    }
    envelope = Object.freeze({
      ...base,
      type: "answer",
      answerDigest,
      transportProfileDigest: requireDigest(
        input.transportProfileDigest,
        "envelope.transportProfileDigest",
      ),
      p2pBindingDigest: requireDigest(input.p2pBindingDigest, "envelope.p2pBindingDigest"),
      webrtcDescription,
    });
  } else if (type === "candidate-batch") {
    const p2pBindingDigest = requireOptionalDigest(input, "p2pBindingDigest");
    if (
      !Array.isArray(input.candidates) ||
      input.candidates.length < 1 ||
      input.candidates.length > P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE
    ) {
      throw new P2PSignalingError("invalid_envelope", "envelope.candidates count is invalid");
    }
    const candidates = input.candidates.map((candidate, index) =>
      parseCandidateEnvelope(candidate, `envelope.candidates[${index}]`),
    );
    assertCandidateBatchConsistency(candidates, base, p2pBindingDigest);
    envelope = Object.freeze({
      ...base,
      type: "candidate-batch",
      ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
      candidates: Object.freeze(candidates),
    });
  } else if (type === "end-of-candidates") {
    const p2pBindingDigest = requireOptionalDigest(input, "p2pBindingDigest");
    envelope = Object.freeze({
      ...base,
      type: "end-of-candidates",
      ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
      candidateCount: requireSafeInteger(
        input.candidateCount,
        "envelope.candidateCount",
        0,
        P2P_SIGNALING_MAX_CANDIDATES_PER_ROLE,
      ),
    });
  } else if (type === "close") {
    if (typeof input.reason !== "string" || !CLOSE_REASONS.has(input.reason)) {
      throw new P2PSignalingError("invalid_envelope", "envelope.reason is invalid");
    }
    const p2pBindingDigest = requireOptionalDigest(input, "p2pBindingDigest");
    envelope = Object.freeze({
      ...base,
      type: "close",
      ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
      reason: input.reason,
    });
  } else {
    envelope = Object.freeze({
      ...base,
      type: "confirm",
      p2pBindingDigest: requireDigest(input.p2pBindingDigest, "envelope.p2pBindingDigest"),
      connectionEpoch: requireSafeInteger(input.connectionEpoch, "envelope.connectionEpoch", 1),
      commitTokenDigest: requireDigest(input.commitTokenDigest, "envelope.commitTokenDigest"),
    });
  }
  const canonicalBytes = canonicalJsonBytes(envelope);
  if (canonicalBytes.byteLength > P2P_SIGNALING_MAX_ENVELOPE_BYTES) {
    throw new P2PSignalingError("payload_too_large", "signaling envelope exceeds 64 KiB");
  }
  return Object.freeze({
    envelope,
    canonicalBytes,
    envelopeDigest: sha256Hex(canonicalBytes),
    envelopeBytes: canonicalBytes.byteLength,
  });
}
