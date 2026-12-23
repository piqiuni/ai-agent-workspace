import {
  FRAGMENT_KINDS,
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_FRAGMENT_PAYLOAD_BYTES,
  MAX_FRAGMENTS,
  MAX_HANDSHAKE_FRAME_BYTES,
  MAX_LOGICAL_MESSAGE_BYTES,
  MAX_NOISE_MESSAGE_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
  P2P_AEAD_TAG_BYTES,
  P2P_OUTER_LENGTH_BYTES,
  P2P_PAYLOAD_HEADER_BYTES,
  P2P_PAYLOAD_MAGIC,
  P2P_RECORD_HEADER_BYTES,
  P2P_WIRE_VERSION,
  type FragmentKind,
} from "./constants.js";
import {
  bytesEqual,
  bytesToHex,
  concatBytes,
  hexToBytes,
  readU32be,
  readU64be,
  writeU32be,
  writeU64be,
} from "./bytes.js";
import { fail } from "./validation-core.js";
import type {
  EncodedFragment,
  FragmentHeader,
  NoiseOuterFrameMetadata,
  ReassembledMessage,
  TransportProfile,
} from "./types.js";

export const FRAGMENT_LIMITS = Object.freeze({
  outerLengthBytes: P2P_OUTER_LENGTH_BYTES,
  recordHeaderBytes: P2P_RECORD_HEADER_BYTES,
  aeadTagBytes: P2P_AEAD_TAG_BYTES,
  maxNoiseMessageBytes: MAX_NOISE_MESSAGE_BYTES,
  maxApplicationPayloadBytes: MAX_APPLICATION_PAYLOAD_BYTES,
  maxNoiseOuterFrameBytes: MAX_NOISE_OUTER_FRAME_BYTES,
  maxHandshakeFrameBytes: MAX_HANDSHAKE_FRAME_BYTES,
  fragmentHeaderBytes: P2P_PAYLOAD_HEADER_BYTES,
  maxFragmentPayloadBytes: MAX_FRAGMENT_PAYLOAD_BYTES,
  maxFragments: MAX_FRAGMENTS,
  maxLogicalMessageBytes: MAX_LOGICAL_MESSAGE_BYTES,
});

export interface DecodedFragmentPayload {
  readonly header: FragmentHeader;
  readonly payload: Uint8Array;
}

export interface FragmentDigestVerifier {
  (logicalMessage: Uint8Array, expectedSha256: string): boolean;
}

function readU64Safe(bytes: Uint8Array, offset: number, label: string): number {
  const value = readU64be(bytes, offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail("out_of_range", `${label} exceeds the safe integer range`, "$");
  }
  return Number(value);
}

function kindToByte(kind: FragmentKind): number {
  return kind === "json" ? 1 : kind === "binary" ? 2 : kind === "p2p-control" ? 3 : 0;
}

function byteToKind(value: number): FragmentKind {
  if (value === 1) return "json";
  if (value === 2) return "binary";
  if (value === 3) return "p2p-control";
  fail("unknown_kind", "Unknown p2p-payload-v1 fragment kind", "$");
}

export function inspectNoiseOuterFrame(bytes: Uint8Array): NoiseOuterFrameMetadata {
  if (!(bytes instanceof Uint8Array)) {
    fail("invalid_format", "Noise outer frame must be a Uint8Array", "$");
  }
  if (bytes.length < P2P_OUTER_LENGTH_BYTES) {
    fail("frame_too_short", "Missing 4-byte Noise outer frame length", "$");
  }
  const messageLength = readU32be(bytes, 0);
  if (messageLength > MAX_NOISE_MESSAGE_BYTES) {
    fail(
      "frame_too_long",
      "Noise message exceeds 65,535 bytes; outer frames above 65,539 bytes are forbidden",
      "$",
    );
  }
  if (messageLength < P2P_RECORD_HEADER_BYTES + P2P_AEAD_TAG_BYTES) {
    fail("frame_too_short", "Noise message is smaller than header plus AEAD tag", "$");
  }
  const outerFrameLength = P2P_OUTER_LENGTH_BYTES + messageLength;
  if (bytes.length < outerFrameLength) {
    fail("length_mismatch", "Noise outer frame is truncated", "$");
  }
  if (bytes.length > outerFrameLength) {
    fail("length_mismatch", "One DataChannel message cannot contain multiple or trailing Noise frames", "$");
  }
  return Object.freeze({
    outerFrameLength,
    noiseMessageLength: messageLength,
    applicationPayloadLength: messageLength - P2P_RECORD_HEADER_BYTES - P2P_AEAD_TAG_BYTES,
  });
}

export function validateNoiseHandshakeFrame(bytes: Uint8Array): number {
  if (!(bytes instanceof Uint8Array)) {
    fail("invalid_format", "Noise handshake frame must be a Uint8Array", "$");
  }
  if (bytes.length < 1 || bytes.length > MAX_HANDSHAKE_FRAME_BYTES) {
    fail(
      bytes.length < 1 ? "frame_too_short" : "frame_too_long",
      "Noise handshake message must be one 1..4,096-byte DataChannel binary message",
      "$",
    );
  }
  return bytes.length;
}

export function validateDataChannelNoiseFrame(
  bytes: Uint8Array,
  profile: TransportProfile,
): NoiseOuterFrameMetadata {
  const metadata = inspectNoiseOuterFrame(bytes);
  if (metadata.outerFrameLength > profile.maxMessageSize) {
    fail(
      "frame_too_long",
      "Negotiated DataChannel maxMessageSize cannot carry this Noise outer frame",
      "$",
    );
  }
  if (metadata.outerFrameLength > profile.maxNoiseOuterFrameBytes) {
    fail(
      "frame_too_long",
      "Negotiated transport profile cannot carry this Noise outer frame",
      "$",
    );
  }
  if (metadata.applicationPayloadLength > profile.maxNoiseApplicationPayloadBytes) {
    fail(
      "frame_too_long",
      "Negotiated transport profile cannot carry this Noise application payload",
      "$",
    );
  }
  return metadata;
}

function validateHeaderMetadata(
  header: FragmentHeader,
  payloadLength?: number,
): void {
  if (header.version !== P2P_WIRE_VERSION) {
    fail("unsupported_version", "Unsupported p2p-payload-v1 header version", "$.version");
  }
  if (!FRAGMENT_KINDS.includes(header.kind)) {
    fail("unknown_kind", "Unknown p2p-payload-v1 fragment kind", "$.kind");
  }
  if (!Number.isSafeInteger(header.messageSeq) || header.messageSeq < 1) {
    fail("out_of_range", "messageSeq must be a positive safe integer", "$.messageSeq");
  }
  if (
    !Number.isSafeInteger(header.fragmentCount) ||
    header.fragmentCount < 1 ||
    header.fragmentCount > MAX_FRAGMENTS
  ) {
    fail("fragment_count_exceeded", "fragmentCount must be in 1..16", "$.fragmentCount");
  }
  if (
    !Number.isSafeInteger(header.fragmentIndex) ||
    header.fragmentIndex < 0 ||
    header.fragmentIndex >= header.fragmentCount
  ) {
    fail("fragment_out_of_order", "fragmentIndex must be inside fragmentCount", "$.fragmentIndex");
  }
  if (
    !Number.isSafeInteger(header.logicalLength) ||
    header.logicalLength < 1 ||
    header.logicalLength > MAX_LOGICAL_MESSAGE_BYTES
  ) {
    fail(
      "logical_message_too_large",
      "logicalLength must be in 1..524,288 bytes",
      "$.logicalLength",
    );
  }
  if (
    !Number.isSafeInteger(header.fragmentOffset) ||
    header.fragmentOffset < 0 ||
    header.fragmentOffset >= header.logicalLength
  ) {
    fail("fragment_out_of_order", "fragmentOffset is outside logicalLength", "$.fragmentOffset");
  }
  try {
    hexToBytes(header.logicalMessageSha256);
  } catch {
    fail("invalid_format", "logicalMessageSha256 must be lowercase SHA-256 hex", "$.logicalMessageSha256");
  }
  if (payloadLength !== undefined) {
    if (payloadLength < 1 || payloadLength > MAX_FRAGMENT_PAYLOAD_BYTES) {
      fail(
        "frame_too_long",
        "Fragment payload must be in 1..65,439 bytes",
        "$",
      );
    }
    const end = header.fragmentOffset + payloadLength;
    if (end > header.logicalLength) {
      fail("fragment_out_of_order", "Fragment payload exceeds logicalLength", "$");
    }
    const isLast = header.fragmentIndex === header.fragmentCount - 1;
    if (isLast && end !== header.logicalLength) {
      fail("length_mismatch", "Last fragment must end exactly at logicalLength", "$");
    }
    if (!isLast && end >= header.logicalLength) {
      fail("length_mismatch", "Non-final fragments must leave bytes for later fragments", "$");
    }
  }
}

export function encodeFragmentPayload(header: FragmentHeader, payload: Uint8Array): EncodedFragment {
  if (!(payload instanceof Uint8Array)) fail("invalid_format", "Fragment payload must be bytes", "$");
  validateHeaderMetadata(header, payload.length);
  const bytes = new Uint8Array(P2P_PAYLOAD_HEADER_BYTES + payload.length);
  bytes.set(P2P_PAYLOAD_MAGIC, 0);
  bytes[4] = header.version;
  bytes[5] = kindToByte(header.kind);
  bytes[6] = 0;
  bytes[7] = 0;
  bytes[8] = header.fragmentIndex;
  bytes[9] = header.fragmentCount;
  bytes[10] = 0;
  bytes[11] = 0;
  writeU64be(bytes, 12, header.messageSeq);
  writeU64be(bytes, 20, header.logicalLength);
  writeU64be(bytes, 28, header.fragmentOffset);
  bytes.set(hexToBytes(header.logicalMessageSha256), 36);
  bytes.set(payload, P2P_PAYLOAD_HEADER_BYTES);
  return Object.freeze({
    header: Object.freeze({ ...header }),
    bytes,
    fragmentPayloadLength: payload.length,
    noiseApplicationPayloadLength: bytes.length,
    noiseOuterFrameLength: bytes.length + P2P_RECORD_HEADER_BYTES + P2P_AEAD_TAG_BYTES + P2P_OUTER_LENGTH_BYTES,
  });
}

export function decodeFragmentPayload(bytes: Uint8Array): DecodedFragmentPayload {
  if (!(bytes instanceof Uint8Array)) fail("invalid_format", "Fragment must be a Uint8Array", "$");
  if (bytes.length < P2P_PAYLOAD_HEADER_BYTES) {
    fail("frame_too_short", "Fragment is shorter than the 68-byte p2p-payload-v1 header", "$");
  }
  for (let index = 0; index < P2P_PAYLOAD_MAGIC.length; index += 1) {
    if (bytes[index] !== P2P_PAYLOAD_MAGIC[index]) {
      fail("invalid_format", "p2p-payload-v1 magic does not match", "$");
    }
  }
  if (bytes[4] !== P2P_WIRE_VERSION) {
    fail("unsupported_version", "Unsupported p2p-payload-v1 header version", "$.version");
  }
  const kind = byteToKind(bytes[5] ?? 0);
  if (bytes[6] !== 0 || bytes[7] !== 0 || bytes[10] !== 0 || bytes[11] !== 0) {
    fail("reserved_nonzero", "Reserved p2p-payload-v1 bits must be zero", "$");
  }
  const header: FragmentHeader = {
    version: P2P_WIRE_VERSION,
    kind,
    messageSeq: readU64Safe(bytes, 12, "messageSeq"),
    logicalLength: readU64Safe(bytes, 20, "logicalLength"),
    fragmentOffset: readU64Safe(bytes, 28, "fragmentOffset"),
    fragmentIndex: bytes[8] ?? 0,
    fragmentCount: bytes[9] ?? 0,
    logicalMessageSha256: bytesToHex(bytes.slice(36, 68)),
  };
  validateHeaderMetadata(header, bytes.length - P2P_PAYLOAD_HEADER_BYTES);
  return Object.freeze({
    header: Object.freeze(header),
    payload: bytes.slice(P2P_PAYLOAD_HEADER_BYTES),
  });
}

export function minimumFragmentCount(logicalLength: number): number {
  if (!Number.isSafeInteger(logicalLength) || logicalLength < 1 || logicalLength > MAX_LOGICAL_MESSAGE_BYTES) {
    fail("logical_message_too_large", "Logical message must be in 1..524,288 bytes", "$");
  }
  return Math.ceil(logicalLength / MAX_FRAGMENT_PAYLOAD_BYTES);
}

export function planFragments(
  kind: FragmentKind,
  messageSeq: number,
  logicalMessage: Uint8Array,
  logicalMessageSha256: string,
  requestedCount?: number,
): readonly EncodedFragment[] {
  if (!(logicalMessage instanceof Uint8Array)) {
    fail("invalid_format", "Logical message must be a Uint8Array", "$");
  }
  const minimum = minimumFragmentCount(logicalMessage.length);
  const maximum = Math.min(MAX_FRAGMENTS, logicalMessage.length);
  const fragmentCount = requestedCount ?? minimum;
  if (!Number.isSafeInteger(fragmentCount) || fragmentCount < minimum || fragmentCount > maximum) {
    fail(
      fragmentCount > MAX_FRAGMENTS ? "fragment_count_exceeded" : "out_of_range",
      `fragmentCount must be in ${minimum}..${maximum}`,
      "$",
    );
  }
  const base = Math.floor(logicalMessage.length / fragmentCount);
  const remainder = logicalMessage.length % fragmentCount;
  const fragments: EncodedFragment[] = [];
  let offset = 0;
  for (let index = 0; index < fragmentCount; index += 1) {
    const length = base + (index < remainder ? 1 : 0);
    const header: FragmentHeader = {
      version: P2P_WIRE_VERSION,
      kind,
      messageSeq,
      fragmentIndex: index,
      fragmentCount,
      logicalLength: logicalMessage.length,
      fragmentOffset: offset,
      logicalMessageSha256,
    };
    const fragment = encodeFragmentPayload(header, logicalMessage.slice(offset, offset + length));
    fragments.push(fragment);
    offset += length;
  }
  return Object.freeze(fragments);
}

function sameFragmentMetadata(left: FragmentHeader, right: FragmentHeader): boolean {
  return (
    left.version === right.version &&
    left.kind === right.kind &&
    left.messageSeq === right.messageSeq &&
    left.fragmentCount === right.fragmentCount &&
    left.logicalLength === right.logicalLength &&
    left.logicalMessageSha256 === right.logicalMessageSha256
  );
}

interface ActiveReassembly {
  readonly header: FragmentHeader;
  readonly fragments: Array<Uint8Array | undefined>;
  receivedCount: number;
  receivedBytes: number;
}

export class FragmentReassembler {
  readonly #verifyDigest: FragmentDigestVerifier;
  readonly #maxFragmentCount: number;
  readonly #maxLogicalMessageBytes: number;
  #nextMessageSeq = 1;
  #active: ActiveReassembly | undefined;
  #failed = false;

  constructor(options: {
    readonly verifyLogicalMessageSha256: FragmentDigestVerifier;
    readonly maxFragmentCount?: number;
    readonly maxLogicalMessageBytes?: number;
  }) {
    if (typeof options.verifyLogicalMessageSha256 !== "function") {
      fail("invalid_format", "verifyLogicalMessageSha256 callback is required", "$");
    }
    const maxFragmentCount = options.maxFragmentCount ?? MAX_FRAGMENTS;
    const maxLogicalMessageBytes = options.maxLogicalMessageBytes ?? MAX_LOGICAL_MESSAGE_BYTES;
    if (!Number.isSafeInteger(maxFragmentCount) || maxFragmentCount < 1 || maxFragmentCount > MAX_FRAGMENTS) {
      fail("out_of_range", "maxFragmentCount is outside 1..16", "$");
    }
    if (
      !Number.isSafeInteger(maxLogicalMessageBytes) ||
      maxLogicalMessageBytes < 1 ||
      maxLogicalMessageBytes > MAX_LOGICAL_MESSAGE_BYTES
    ) {
      fail("out_of_range", "maxLogicalMessageBytes exceeds 524,288", "$");
    }
    this.#verifyDigest = options.verifyLogicalMessageSha256;
    this.#maxFragmentCount = maxFragmentCount;
    this.#maxLogicalMessageBytes = maxLogicalMessageBytes;
  }

  get failed(): boolean {
    return this.#failed;
  }

  get nextMessageSeq(): number {
    return this.#nextMessageSeq;
  }

  push(bytes: Uint8Array): ReassembledMessage | undefined {
    try {
      if (this.#failed) {
        fail("basic_constraint_violation", "Fragment reassembler is closed after a protocol error", "$");
      }
      const decoded = decodeFragmentPayload(bytes);
      const header = decoded.header;
      if (header.fragmentCount > this.#maxFragmentCount) {
        fail("fragment_count_exceeded", "Fragment count exceeds negotiated limit", "$.fragmentCount");
      }
      if (header.logicalLength > this.#maxLogicalMessageBytes) {
        fail("logical_message_too_large", "Logical length exceeds negotiated limit", "$.logicalLength");
      }
      if (this.#active === undefined) {
        if (header.messageSeq !== this.#nextMessageSeq) {
          fail("sequence_out_of_order", "Expected next messageSeq", "$.messageSeq");
        }
        if (header.fragmentIndex !== 0 || header.fragmentOffset !== 0) {
          fail("fragment_gap", "Reassembly must start at fragment 0 offset 0", "$.fragmentIndex");
        }
        this.#active = {
          header,
          fragments: new Array<Uint8Array | undefined>(header.fragmentCount),
          receivedCount: 0,
          receivedBytes: 0,
        };
      } else if (!sameFragmentMetadata(this.#active.header, header)) {
        fail("fragment_metadata_mismatch", "Fragment metadata changed during reassembly", "$");
      }

      const active = this.#active;
      if (active === undefined) fail("basic_constraint_violation", "Reassembly state is unavailable", "$");
      if (active.fragments[header.fragmentIndex] !== undefined) {
        fail("fragment_duplicate", "Duplicate fragmentIndex", "$.fragmentIndex");
      }
      if (header.fragmentIndex !== active.receivedCount) {
        fail(
          header.fragmentIndex > active.receivedCount ? "fragment_gap" : "fragment_out_of_order",
          "Fragments must arrive in contiguous index order",
          "$.fragmentIndex",
        );
      }
      if (header.fragmentOffset !== active.receivedBytes) {
        fail("fragment_out_of_order", "fragmentOffset does not equal prior bytes", "$.fragmentOffset");
      }
      active.fragments[header.fragmentIndex] = decoded.payload;
      active.receivedCount += 1;
      active.receivedBytes += decoded.payload.length;
      if (active.receivedBytes > header.logicalLength) {
        fail("length_mismatch", "Reassembled bytes exceed logicalLength", "$");
      }
      if (active.receivedCount < header.fragmentCount) return undefined;
      if (active.receivedBytes !== header.logicalLength) {
        fail("length_mismatch", "Reassembled bytes do not equal logicalLength", "$");
      }
      const parts: Uint8Array[] = [];
      for (const part of active.fragments) {
        if (part === undefined) fail("fragment_gap", "Missing fragment at completion", "$");
        parts.push(part);
      }
      const logicalMessage = concatBytes(...parts);
      if (!this.#verifyDigest(logicalMessage, header.logicalMessageSha256)) {
        fail(
          "digest_verification_failed",
          "Logical message SHA-256 does not match fragment header",
          "$.logicalMessageSha256",
        );
      }
      this.#active = undefined;
      this.#nextMessageSeq += 1;
      return Object.freeze({
        kind: header.kind,
        messageSeq: header.messageSeq,
        logicalMessage,
        logicalMessageSha256: header.logicalMessageSha256,
      });
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  finish(): void {
    if (this.#failed) {
      fail(
        "basic_constraint_violation",
        "Fragment reassembler is closed after a protocol error",
        "$",
      );
    }
    if (this.#active !== undefined) {
      this.#failed = true;
      fail("fragment_gap", "Unfinished logical message at reassembler finish", "$");
    }
  }
}

export function fragmentBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return bytesEqual(left, right);
}
