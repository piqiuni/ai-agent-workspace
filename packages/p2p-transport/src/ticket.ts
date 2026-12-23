import {
  CANDIDATE_COMPONENTS,
  CANDIDATE_STATES,
  CANDIDATE_TRANSPORTS,
  CANDIDATE_TYPES,
  MAX_CANDIDATES_PER_END,
  MAX_FRAGMENTS,
  MAX_LOGICAL_MESSAGE_BYTES,
  MAX_SIGNALING_ENVELOPES,
  MAX_SIGNALING_ENVELOPE_BYTES,
  MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES,
  MOBILE_PROTOCOL_VERSION,
  P2P_BINDING_VERSION,
  P2P_PAYLOAD_VERSION,
  P2P_SIGNALING_VERSION,
  P2P_TRANSPORT_PROFILE_VERSION,
  P2P_TRANSPORT_VERSION,
  P2P_WIRE_VERSION,
  TICKET_TTL_MS,
  TRANSPORT_PROFILE_KINDS,
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
  WERIFT_ALTERNATE_MAX_APPLICATION_PAYLOAD_BYTES,
  WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES,
  type CandidateComponent,
  type CandidateState,
  type CandidateTransport,
  type CandidateType,
  type TransportProfileKind,
} from "./constants.js";
import {
  assertAllowedKeys,
  assertNoSensitiveFields,
  assertRecord,
  childPath,
  deepFreeze,
  fail,
  hasOwn,
  readArray,
  readBoolean,
  readEnum,
  readExactString,
  readExtensions,
  readHexDigest,
  readInteger,
  readOpaqueId,
  readString,
  readUuidV4,
  readVersion,
} from "./validation-core.js";
import { utf8ByteLength } from "./bytes.js";
import type {
  AnswerDescription,
  CandidateDescriptor,
  CandidateTicket,
  CandidatePolicyDescription,
  DtlsFingerprint,
  IceProfile,
  OfferDescription,
  P2pAttemptLimits,
  TicketAuthContext,
  TransportProfile,
} from "./types.js";

const PROFILE_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3}$/;
const ICE_UFRAG_PATTERN = /^[A-Za-z0-9+/]{4,64}$/;
const ICE_PASSWORD_PATTERN = /^[A-Za-z0-9+/]{16,64}$/;
const DTLS_FINGERPRINT_PATTERN = /^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/;
const ED25519_SIGNATURE_PATTERN = /^[0-9a-f]{128}$/;
const MAX_MESSAGE_SIZE_LIMIT = 16 * 1024 * 1024;

function assertNoNul(value: string, key: string, path: string): void {
  if (value.includes("\0")) fail("invalid_format", `'${key}' must not contain NUL`, childPath(path, key));
}

export function parseTransportProfile(input: unknown, path = "$"): TransportProfile {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "version",
      "kind",
      "dataChannelLabel",
      "reliable",
      "ordered",
      "binary",
      "payloadVersion",
      "maxMessageSize",
      "maxNoiseOuterFrameBytes",
      "maxNoiseApplicationPayloadBytes",
      "maxFragmentCount",
      "maxLogicalMessageBytes",
    ],
    [],
    path,
  );
  readExactString(record, "version", P2P_TRANSPORT_PROFILE_VERSION, path);
  const kind = readEnum(record, "kind", TRANSPORT_PROFILE_KINDS, path);
  readExactString(record, "dataChannelLabel", "sovrel-p2p-v1", path);
  readBoolean(record, "reliable", true, path);
  readBoolean(record, "ordered", true, path);
  readBoolean(record, "binary", true, path);
  readExactString(record, "payloadVersion", P2P_PAYLOAD_VERSION, path);
  const maxMessageSize = readInteger(record, "maxMessageSize", 1, MAX_MESSAGE_SIZE_LIMIT, path);
  const maxNoiseOuterFrameBytes = readInteger(
    record,
    "maxNoiseOuterFrameBytes",
    1,
    MAX_NOISE_OUTER_FRAME_BYTES,
    path,
  );
  const maxNoiseApplicationPayloadBytes = readInteger(
    record,
    "maxNoiseApplicationPayloadBytes",
    1,
    MAX_APPLICATION_PAYLOAD_BYTES,
    path,
  );
  const maxFragmentCount = readInteger(record, "maxFragmentCount", 1, MAX_FRAGMENTS, path);
  const maxLogicalMessageBytes = readInteger(
    record,
    "maxLogicalMessageBytes",
    1,
    MAX_LOGICAL_MESSAGE_BYTES,
    path,
  );
  if (kind === "primary-v1") {
    if (
      maxNoiseOuterFrameBytes !== MAX_NOISE_OUTER_FRAME_BYTES ||
      maxNoiseApplicationPayloadBytes !== MAX_APPLICATION_PAYLOAD_BYTES
    ) {
      fail(
        "unsupported_transport_profile",
        "primary-v1 must use the full 65,507 / 65,539 Noise boundary",
        path,
      );
    }
    if (maxMessageSize < MAX_NOISE_OUTER_FRAME_BYTES) {
      fail(
        "unsupported_transport_profile",
        "primary-v1 DataChannel maxMessageSize must fit one 65,539-byte frame",
        childPath(path, "maxMessageSize"),
      );
    }
  } else {
    if (
      maxNoiseOuterFrameBytes !== WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES ||
      maxNoiseApplicationPayloadBytes !== WERIFT_ALTERNATE_MAX_APPLICATION_PAYLOAD_BYTES
    ) {
      fail(
        "unsupported_transport_profile",
        "werift-fallback-v1 must use the explicit 65,504 / 65,536 boundary",
        path,
      );
    }
    if (maxMessageSize < WERIFT_ALTERNATE_MAX_NOISE_OUTER_FRAME_BYTES) {
      fail(
        "unsupported_transport_profile",
        "werift-fallback-v1 DataChannel maxMessageSize must fit one 65,536-byte frame",
        childPath(path, "maxMessageSize"),
      );
    }
  }
  return deepFreeze({
    version: P2P_TRANSPORT_PROFILE_VERSION,
    kind,
    dataChannelLabel: "sovrel-p2p-v1",
    reliable: true,
    ordered: true,
    binary: true,
    payloadVersion: P2P_PAYLOAD_VERSION,
    maxMessageSize,
    maxNoiseOuterFrameBytes,
    maxNoiseApplicationPayloadBytes,
    maxFragmentCount,
    maxLogicalMessageBytes,
  });
}

export function parseIceProfile(input: unknown, path = "$"): IceProfile {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    ["id", "transport", "stunMode", "turnEnabled", "publicStunEnabled"],
    ["stunServiceId"],
    path,
  );
  const id = readString(record, "id", path, {
    minChars: 1,
    maxChars: 128,
    pattern: PROFILE_ID_PATTERN,
  });
  readExactString(record, "transport", "udp", path);
  const stunMode = readEnum(record, "stunMode", ["none", "self-hosted"] as const, path);
  readBoolean(record, "turnEnabled", false, path);
  readBoolean(record, "publicStunEnabled", false, path);
  const stunServiceId =
    stunMode === "self-hosted"
      ? readOpaqueId(record, "stunServiceId", path)
      : !hasOwn(record, "stunServiceId")
        ? undefined
        : fail(
            "protocol_invariant",
            "stunServiceId is only allowed for self-hosted STUN",
            childPath(path, "stunServiceId"),
          );
  return deepFreeze({
    id,
    transport: "udp",
    stunMode,
    ...(stunServiceId === undefined ? {} : { stunServiceId }),
    turnEnabled: false,
    publicStunEnabled: false,
  });
}

export function parseP2pAttemptLimits(input: unknown, path = "$"): P2pAttemptLimits {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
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
  return deepFreeze({
    maxCandidatesPerEnd: readInteger(
      record,
      "maxCandidatesPerEnd",
      1,
      MAX_CANDIDATES_PER_END,
      path,
    ),
    maxSignalingEnvelopes: readInteger(
      record,
      "maxSignalingEnvelopes",
      1,
      MAX_SIGNALING_ENVELOPES,
      path,
    ),
    maxEnvelopeBytes: readInteger(
      record,
      "maxEnvelopeBytes",
      1,
      MAX_SIGNALING_ENVELOPE_BYTES,
      path,
    ),
    maxTotalCiphertextBytes: readInteger(
      record,
      "maxTotalCiphertextBytes",
      1,
      MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES,
      path,
    ),
    maxLogicalMessageBytes: readInteger(
      record,
      "maxLogicalMessageBytes",
      1,
      MAX_LOGICAL_MESSAGE_BYTES,
      path,
    ),
    maxFragments: readInteger(record, "maxFragments", 1, MAX_FRAGMENTS, path),
  });
}

function parseAuthContext(input: unknown, path: string): TicketAuthContext {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    ["authority", "algorithm", "signerKeyEpoch", "signature"],
    [],
    path,
  );
  readExactString(record, "authority", "gateway", path);
  readExactString(record, "algorithm", "ed25519", path);
  const signerKeyEpoch = readInteger(record, "signerKeyEpoch", 0, Number.MAX_SAFE_INTEGER, path);
  const signature = readString(record, "signature", path, {
    minChars: 128,
    maxChars: 128,
    pattern: ED25519_SIGNATURE_PATTERN,
  });
  return deepFreeze({
    authority: "gateway",
    algorithm: "ed25519",
    signerKeyEpoch,
    signature,
  });
}

export function parseCandidateTicket(input: unknown, path = "$"): CandidateTicket {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    [
      "v",
      "bindingVersion",
      "protocolVersion",
      "transportVersion",
      "signalingVersion",
      "gatewayId",
      "deviceId",
      "gatewayKeyEpoch",
      "deviceKeyEpoch",
      "grantRevision",
      "capabilitySetDigest",
      "p2pPolicyRevision",
      "killGeneration",
      "routeGeneration",
      "p2pSessionId",
      "bootstrapDigest",
      "connectionNonce",
      "offererRole",
      "answererRole",
      "allowedIceProfiles",
      "candidatePolicy",
      "limits",
      "issuedAt",
      "expiresAt",
      "authContext",
    ],
    ["extensions"],
    path,
  );
  readVersion(record, "v", path);
  readExactString(record, "bindingVersion", P2P_BINDING_VERSION, path);
  readExactString(record, "protocolVersion", MOBILE_PROTOCOL_VERSION, path);
  readExactString(record, "transportVersion", P2P_TRANSPORT_VERSION, path);
  readExactString(record, "signalingVersion", P2P_SIGNALING_VERSION, path);
  const gatewayId = readOpaqueId(record, "gatewayId", path);
  const deviceId = readOpaqueId(record, "deviceId", path);
  const gatewayKeyEpoch = readInteger(
    record,
    "gatewayKeyEpoch",
    0,
    Number.MAX_SAFE_INTEGER,
    path,
  );
  const deviceKeyEpoch = readInteger(record, "deviceKeyEpoch", 0, Number.MAX_SAFE_INTEGER, path);
  const grantRevision = readInteger(record, "grantRevision", 0, Number.MAX_SAFE_INTEGER, path);
  const capabilitySetDigest = readHexDigest(record, "capabilitySetDigest", path);
  const p2pPolicyRevision = readInteger(
    record,
    "p2pPolicyRevision",
    0,
    Number.MAX_SAFE_INTEGER,
    path,
  );
  const killGeneration = readInteger(record, "killGeneration", 0, Number.MAX_SAFE_INTEGER, path);
  const routeGeneration = readInteger(record, "routeGeneration", 1, Number.MAX_SAFE_INTEGER, path);
  const p2pSessionId = readUuidV4(record, "p2pSessionId", path);
  const bootstrapDigest = readHexDigest(record, "bootstrapDigest", path);
  const connectionNonce = readHexDigest(record, "connectionNonce", path, { nonZero: true });
  readExactString(record, "offererRole", "mobile", path);
  readExactString(record, "answererRole", "gateway", path);

  const profiles = readArray(record, "allowedIceProfiles", 1, 4, path).map((item, index) =>
    parseIceProfile(item, childPath(childPath(path, "allowedIceProfiles"), index)),
  );
  if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) {
    fail("protocol_invariant", "ICE profile ids must be unique", childPath(path, "allowedIceProfiles"));
  }
  const candidatePolicy = parseCandidatePolicy(
    record.candidatePolicy,
    childPath(path, "candidatePolicy"),
  );
  if (
    candidatePolicy.gatherSrflx &&
    !profiles.some((profile) => profile.stunMode === "self-hosted")
  ) {
    fail(
      "protocol_invariant",
      "gatherSrflx requires an allowed self-hosted STUN profile",
      childPath(path, "candidatePolicy"),
    );
  }
  const limits = parseP2pAttemptLimits(record.limits, childPath(path, "limits"));
  if (candidatePolicy.maxCandidatesPerEnd > limits.maxCandidatesPerEnd) {
    fail(
      "protocol_invariant",
      "candidatePolicy.maxCandidatesPerEnd exceeds the signed attempt limit",
      childPath(path, "candidatePolicy"),
    );
  }
  const issuedAt = readInteger(record, "issuedAt", 0, Number.MAX_SAFE_INTEGER, path);
  const expiresAt = readInteger(record, "expiresAt", 1, Number.MAX_SAFE_INTEGER, path);
  if (expiresAt <= issuedAt) {
    fail("protocol_invariant", "Ticket expiresAt must be after issuedAt", childPath(path, "expiresAt"));
  }
  if (expiresAt - issuedAt !== TICKET_TTL_MS) {
    fail(
      "protocol_invariant",
      `Ticket TTL must be exactly ${TICKET_TTL_MS} ms`,
      childPath(path, "expiresAt"),
    );
  }
  const authContext = parseAuthContext(record.authContext, childPath(path, "authContext"));
  if (authContext.signerKeyEpoch !== gatewayKeyEpoch) {
    fail(
      "protocol_invariant",
      "Ticket signerKeyEpoch must equal gatewayKeyEpoch",
      childPath(childPath(path, "authContext"), "signerKeyEpoch"),
    );
  }
  const extensions = readExtensions(record, path);
  return deepFreeze({
    v: P2P_WIRE_VERSION,
    bindingVersion: P2P_BINDING_VERSION,
    protocolVersion: MOBILE_PROTOCOL_VERSION,
    transportVersion: P2P_TRANSPORT_VERSION,
    signalingVersion: P2P_SIGNALING_VERSION,
    gatewayId,
    deviceId,
    gatewayKeyEpoch,
    deviceKeyEpoch,
    grantRevision,
    capabilitySetDigest,
    p2pPolicyRevision,
    killGeneration,
    routeGeneration,
    p2pSessionId,
    bootstrapDigest,
    connectionNonce,
    offererRole: "mobile",
    answererRole: "gateway",
    allowedIceProfiles: Object.freeze(profiles),
    candidatePolicy,
    limits,
    issuedAt,
    expiresAt,
    authContext,
    ...(extensions === undefined ? {} : { extensions }),
  });
}

function parseCandidatePolicy(input: unknown, path: string): CandidatePolicyDescription {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    ["gatherHost", "gatherSrflx", "gatherRelay", "trickle", "maxCandidatesPerEnd"],
    [],
    path,
  );
  const gatherHost = readBoolean(record, "gatherHost", undefined, path);
  const gatherSrflx = readBoolean(record, "gatherSrflx", undefined, path);
  if (!gatherHost && !gatherSrflx) {
    fail("protocol_invariant", "At least one of host or srflx gathering must be enabled", path);
  }
  readBoolean(record, "gatherRelay", false, path);
  readBoolean(record, "trickle", true, path);
  const maxCandidatesPerEnd = readInteger(
    record,
    "maxCandidatesPerEnd",
    1,
    MAX_CANDIDATES_PER_END,
    path,
  );
  return deepFreeze({
    gatherHost,
    gatherSrflx,
    gatherRelay: false,
    trickle: true,
    maxCandidatesPerEnd,
  });
}

function parseDtlsFingerprints(input: unknown, path: string): readonly DtlsFingerprint[] {
  if (!Array.isArray(input)) fail("expected_array", "Expected DTLS fingerprint array", path);
  if (input.length < 1 || input.length > 4) {
    fail("out_of_range", "DTLS fingerprint count is outside 1..4", path);
  }
  const fingerprints = input.map((item, index) => {
    const itemPath = childPath(path, index);
    assertNoSensitiveFields(item, [], itemPath);
    const record = assertRecord(item, itemPath);
    assertAllowedKeys(record, ["algorithm", "value"], [], itemPath);
    readExactString(record, "algorithm", "sha-256", itemPath);
    const value = readString(record, "value", itemPath, {
      minChars: 95,
      maxChars: 95,
      pattern: DTLS_FINGERPRINT_PATTERN,
    });
    return deepFreeze({ algorithm: "sha-256" as const, value });
  });
  if (new Set(fingerprints.map((item) => item.value)).size !== fingerprints.length) {
    fail("protocol_invariant", "DTLS fingerprints must be unique", path);
  }
  return Object.freeze(fingerprints);
}

function parseDescription(
  input: unknown,
  expectedType: "offer" | "answer",
  path: string,
): OfferDescription | AnswerDescription {
  assertNoSensitiveFields(
    input,
    [{ path: childPath(path, "icePassword"), kind: "ice-password" }],
    path,
  );
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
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
  readExactString(record, "descriptionType", expectedType, path);
  const sdp = readString(record, "sdp", path, {
    minChars: 1,
    maxChars: 48 * 1024,
    maxBytes: 48 * 1024,
    allowControl: true,
  });
  assertNoNul(sdp, "sdp", path);
  const iceUfrag = readString(record, "iceUfrag", path, {
    minChars: 4,
    maxChars: 64,
    pattern: ICE_UFRAG_PATTERN,
  });
  assertNoNul(iceUfrag, "iceUfrag", path);
  const icePassword = readString(record, "icePassword", path, {
    minChars: 16,
    maxChars: 64,
    pattern: ICE_PASSWORD_PATTERN,
  });
  assertNoNul(icePassword, "icePassword", path);
  const dtlsRole =
    expectedType === "offer"
      ? readExactString(record, "dtlsRole", "actpass", path)
      : readEnum(record, "dtlsRole", ["active", "passive"] as const, path);
  const dtlsFingerprints = parseDtlsFingerprints(
    record.dtlsFingerprints,
    childPath(path, "dtlsFingerprints"),
  );
  const candidatePolicy = parseCandidatePolicy(
    record.candidatePolicy,
    childPath(path, "candidatePolicy"),
  );
  return deepFreeze({
    descriptionType: expectedType,
    sdp,
    iceUfrag,
    icePassword,
    dtlsRole,
    dtlsFingerprints,
    candidatePolicy,
  } as OfferDescription | AnswerDescription);
}

export function parseOfferDescription(input: unknown, path = "$"): OfferDescription {
  return parseDescription(input, "offer", path) as OfferDescription;
}

export function parseAnswerDescription(input: unknown, path = "$"): AnswerDescription {
  return parseDescription(input, "answer", path) as AnswerDescription;
}

export function parseCandidateDescriptor(input: unknown, path = "$"): CandidateDescriptor {
  assertNoSensitiveFields(input, [], path);
  const record = assertRecord(input, path);
  assertAllowedKeys(
    record,
    ["foundation", "component", "transport", "address", "port", "priority", "type"],
    ["relatedAddress", "relatedPort"],
    path,
  );
  const foundation = readString(record, "foundation", path, {
    minChars: 1,
    maxChars: 32,
    pattern: /^[A-Za-z0-9+/]+$/,
  });
  const component: CandidateComponent = readEnum(record, "component", CANDIDATE_COMPONENTS, path);
  const transport: CandidateTransport = readEnum(
    record,
    "transport",
    CANDIDATE_TRANSPORTS,
    path,
  );
  const address = readString(record, "address", path, {
    minChars: 1,
    maxChars: 253,
    pattern: /^[A-Za-z0-9.:[\]_-]+$/,
  });
  const port = readInteger(record, "port", 1, 65_535, path);
  const priority = readInteger(record, "priority", 0, 0x7fff_ffff, path);
  const type: CandidateType = readEnum(record, "type", CANDIDATE_TYPES, path);
  const hasRelatedAddress = hasOwn(record, "relatedAddress");
  const hasRelatedPort = hasOwn(record, "relatedPort");
  const relatedAddress = hasRelatedAddress
    ? readString(record, "relatedAddress", path, {
          minChars: 1,
          maxChars: 253,
          pattern: /^[A-Za-z0-9.:[\]_-]+$/,
        })
    : undefined;
  const relatedPort = hasRelatedPort
    ? readInteger(record, "relatedPort", 1, 65_535, path)
    : undefined;
  const hasRelated = hasRelatedAddress || hasRelatedPort;
  if (hasRelatedAddress !== hasRelatedPort) {
    fail("protocol_invariant", "relatedAddress and relatedPort must appear together", path);
  }
  if (type === "host" && hasRelated) {
    fail("protocol_invariant", "host candidates cannot carry a related address", path);
  }
  if (type !== "host" && !hasRelated) {
    fail("protocol_invariant", "srflx/prflx candidates require relatedAddress and relatedPort", path);
  }
  return deepFreeze({
    foundation,
    component,
    transport,
    address,
    port,
    priority,
    type,
    ...(relatedAddress === undefined ? {} : { relatedAddress }),
    ...(relatedPort === undefined ? {} : { relatedPort }),
  });
}

export function parseCandidateStateEnum(record: Record<string, unknown>, path: string): CandidateState {
  return readEnum(record, "candidateState", CANDIDATE_STATES, path);
}

export function assertCandidatePolicyMatchesTicket(
  policy: CandidatePolicyDescription,
  ticket: CandidateTicket,
  path = "$.candidatePolicy",
): void {
  const signed = ticket.candidatePolicy;
  if (
    policy.gatherHost !== signed.gatherHost ||
    policy.gatherSrflx !== signed.gatherSrflx ||
    policy.gatherRelay !== signed.gatherRelay ||
    policy.trickle !== signed.trickle ||
    policy.maxCandidatesPerEnd !== signed.maxCandidatesPerEnd
  ) {
    fail("protocol_invariant", "WebRTC candidate policy does not match the signed ticket", path);
  }
}
