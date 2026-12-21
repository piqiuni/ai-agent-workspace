import { HARD_PROTOCOL_LIMITS } from "./limits.js";
import type { BinaryTransferFrame, BinaryTransferKind } from "./protocol.js";

export const BINARY_TRANSFER_FRAME_VERSION = 1;
export const BINARY_TRANSFER_FRAME_HEADER_BYTES = 64;
export const SHA256_BYTES = 32;
export const UUID_BYTES = 16;

export type BinaryTransferFrameErrorCode =
  | "invalid_options"
  | "invalid_transfer_id"
  | "invalid_kind"
  | "invalid_offset"
  | "invalid_digest"
  | "invalid_payload"
  | "payload_too_large"
  | "unexpected_eof"
  | "trailing_bytes"
  | "unsupported_version"
  | "reserved_nonzero";

export class BinaryTransferFrameError extends Error {
  readonly code: BinaryTransferFrameErrorCode;

  constructor(code: BinaryTransferFrameErrorCode, message?: string) {
    super(message ?? code);
    this.name = "BinaryTransferFrameError";
    this.code = code;
  }
}

export interface BinaryTransferCodecOptions {
  readonly maxPayloadBytes?: number;
}

function resolveMaxPayload(options: BinaryTransferCodecOptions): number {
  const value = options.maxPayloadBytes ?? HARD_PROTOCOL_LIMITS.maxBinaryFrameBytes;
  if (
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > HARD_PROTOCOL_LIMITS.maxBinaryFrameBytes
  ) {
    throw new BinaryTransferFrameError(
      "invalid_options",
      "maxPayloadBytes must be between 0 and the protocol hard limit",
    );
  }
  return value;
}

function parseUuidBytes(uuid: string): Uint8Array {
  if (
    typeof uuid !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uuid)
  ) {
    throw new BinaryTransferFrameError("invalid_transfer_id", "transferId must be a UUID");
  }
  const hex = uuid.replaceAll("-", "");
  const bytes = new Uint8Array(UUID_BYTES);
  for (let index = 0; index < UUID_BYTES; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function formatUuidBytes(bytes: Uint8Array, offset: number): string {
  let hex = "";
  for (let index = 0; index < UUID_BYTES; index += 1) {
    hex += (bytes[offset + index] ?? 0).toString(16).padStart(2, "0");
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function kindToByte(kind: BinaryTransferKind): number {
  if (kind === "upload") return 1;
  if (kind === "download") return 2;
  throw new BinaryTransferFrameError("invalid_kind", "Transfer kind must be upload or download");
}

function byteToKind(value: number): BinaryTransferKind {
  if (value === 1) return "upload";
  if (value === 2) return "download";
  throw new BinaryTransferFrameError("invalid_kind", "Unknown binary transfer kind");
}

function writeU64(bytes: Uint8Array, offset: number, value: bigint): void {
  for (let index = 7; index >= 0; index -= 1) {
    bytes[offset + index] = Number(value & 0xffn);
    value >>= 8n;
  }
}

function readU64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value = (value << 8n) | BigInt(bytes[offset + index] ?? 0);
  }
  return value;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = (value >>> 24) & 0xff;
  bytes[offset + 1] = (value >>> 16) & 0xff;
  bytes[offset + 2] = (value >>> 8) & 0xff;
  bytes[offset + 3] = value & 0xff;
}

export function encodeBinaryTransferFrame(
  frame: BinaryTransferFrame,
  options: BinaryTransferCodecOptions = {},
): Uint8Array {
  const maxPayloadBytes = resolveMaxPayload(options);
  const transferId = parseUuidBytes(frame.transferId);
  const kind = kindToByte(frame.kind);
  if (!Number.isSafeInteger(frame.offset) || frame.offset < 0) {
    throw new BinaryTransferFrameError("invalid_offset", "Offset must be a non-negative safe integer");
  }
  if (!(frame.sha256 instanceof Uint8Array) || frame.sha256.length !== SHA256_BYTES) {
    throw new BinaryTransferFrameError("invalid_digest", "sha256 must contain exactly 32 bytes");
  }
  if (!(frame.payload instanceof Uint8Array)) {
    throw new BinaryTransferFrameError("invalid_payload", "payload must be a Uint8Array");
  }
  if (frame.payload.length > maxPayloadBytes) {
    throw new BinaryTransferFrameError("payload_too_large");
  }

  const output = new Uint8Array(BINARY_TRANSFER_FRAME_HEADER_BYTES + frame.payload.length);
  output[0] = BINARY_TRANSFER_FRAME_VERSION;
  output[1] = kind;
  output[2] = 0;
  output[3] = 0;
  output.set(transferId, 4);
  writeU64(output, 20, BigInt(frame.offset));
  writeU32(output, 28, frame.payload.length);
  output.set(frame.sha256, 32);
  output.set(frame.payload, BINARY_TRANSFER_FRAME_HEADER_BYTES);
  return output;
}

export function decodeBinaryTransferFrame(
  bytes: Uint8Array,
  options: BinaryTransferCodecOptions = {},
): BinaryTransferFrame {
  const maxPayloadBytes = resolveMaxPayload(options);
  if (!(bytes instanceof Uint8Array)) {
    throw new BinaryTransferFrameError("invalid_payload", "Frame must be a Uint8Array");
  }
  if (bytes.length < BINARY_TRANSFER_FRAME_HEADER_BYTES) {
    throw new BinaryTransferFrameError("unexpected_eof", "Binary transfer header is incomplete");
  }
  if (bytes[0] !== BINARY_TRANSFER_FRAME_VERSION) {
    throw new BinaryTransferFrameError("unsupported_version", "Unsupported binary transfer frame version");
  }
  const kind = byteToKind(bytes[1] ?? 0);
  if (bytes[2] !== 0 || bytes[3] !== 0) {
    throw new BinaryTransferFrameError("reserved_nonzero", "Reserved header bytes must be zero");
  }
  const payloadLength = readU32(bytes, 28);
  if (payloadLength > maxPayloadBytes) {
    throw new BinaryTransferFrameError("payload_too_large");
  }
  const expectedLength = BINARY_TRANSFER_FRAME_HEADER_BYTES + payloadLength;
  if (bytes.length < expectedLength) {
    throw new BinaryTransferFrameError("unexpected_eof", "Binary transfer payload is incomplete");
  }
  if (bytes.length > expectedLength) {
    throw new BinaryTransferFrameError("trailing_bytes", "Binary transfer frame has trailing bytes");
  }
  const offsetBigInt = readU64(bytes, 20);
  if (offsetBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BinaryTransferFrameError("invalid_offset", "Offset exceeds the safe integer range");
  }

  return {
    transferId: formatUuidBytes(bytes, 4),
    kind,
    offset: Number(offsetBigInt),
    sha256: bytes.slice(32, 32 + SHA256_BYTES),
    payload: bytes.slice(BINARY_TRANSFER_FRAME_HEADER_BYTES, expectedLength),
  };
}

export function binaryTransferFrameKindByte(kind: BinaryTransferKind): number {
  return kindToByte(kind);
}
