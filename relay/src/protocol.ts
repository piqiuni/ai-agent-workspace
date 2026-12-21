import { randomUUID } from "node:crypto";

export const RELAY_PATH = "/relay/v1";
export const RELAY_PROTOCOL_MAGIC = Buffer.from("SRL1", "ascii");
export const RELAY_CONTROL_HEADER_BYTES = 12;
export const RELAY_ACCEPTED_FRAME_BYTES = RELAY_CONTROL_HEADER_BYTES + 24;
export const RELAY_MAX_CONTROL_BYTES = 4096;
export const RELAY_MIN_ROUTE_ID_BYTES = 16;
export const RELAY_MAX_ROUTE_ID_BYTES = 128;
export const RELAY_MIN_CREDENTIAL_BYTES = 16;
export const RELAY_MAX_CREDENTIAL_BYTES = 2048;

const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const UUID_BYTES_PATTERN = /^[0-9a-f]{32}$/i;

export const RelayFrameType = {
  Join: 1,
  Accepted: 2,
} as const;

export type RelayFrameTypeValue = (typeof RelayFrameType)[keyof typeof RelayFrameType];

export type RelayPeerRole = "gateway" | "mobile";

export type RelayProtocolErrorCode =
  | "control_too_large"
  | "magic_invalid"
  | "type_invalid"
  | "role_invalid"
  | "flags_invalid"
  | "route_id_length_invalid"
  | "route_id_invalid"
  | "credential_length_invalid"
  | "payload_length_invalid"
  | "trailing_bytes";

export class RelayProtocolError extends Error {
  readonly code: RelayProtocolErrorCode;

  constructor(code: RelayProtocolErrorCode) {
    super(code);
    this.name = "RelayProtocolError";
    this.code = code;
  }
}

export interface RelayJoinFrame {
  readonly role: RelayPeerRole;
  readonly routeId: string;
  readonly credential: Buffer;
}

export interface RelayAcceptedFrame {
  readonly role: RelayPeerRole;
  readonly connectionId: string;
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
}

function roleToByte(role: RelayPeerRole): number {
  return role === "gateway" ? 1 : 2;
}

function byteToRole(value: number): RelayPeerRole {
  if (value === 1) return "gateway";
  if (value === 2) return "mobile";
  throw new RelayProtocolError("role_invalid");
}

function assertBuffer(input: Buffer): void {
  if (!Buffer.isBuffer(input)) {
    throw new TypeError("relay frame must be a Buffer");
  }
}

function writeHeader(
  type: RelayFrameTypeValue,
  role: RelayPeerRole,
  routeIdLength: number,
  payloadLength: number,
): Buffer {
  const header = Buffer.allocUnsafe(RELAY_CONTROL_HEADER_BYTES);
  RELAY_PROTOCOL_MAGIC.copy(header, 0);
  header.writeUInt8(type, 4);
  header.writeUInt8(roleToByte(role), 5);
  header.writeUInt16BE(0, 6);
  header.writeUInt8(routeIdLength, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16BE(payloadLength, 10);
  return header;
}

function parseHeader(input: Buffer): {
  type: RelayFrameTypeValue;
  role: RelayPeerRole;
  routeIdLength: number;
  payloadLength: number;
  bodyOffset: number;
} {
  assertBuffer(input);
  if (input.byteLength > RELAY_MAX_CONTROL_BYTES) {
    throw new RelayProtocolError("control_too_large");
  }
  if (input.byteLength < RELAY_CONTROL_HEADER_BYTES) {
    throw new RelayProtocolError("magic_invalid");
  }
  if (!input.subarray(0, 4).equals(RELAY_PROTOCOL_MAGIC)) {
    throw new RelayProtocolError("magic_invalid");
  }
  const type = input.readUInt8(4);
  if (type !== RelayFrameType.Join && type !== RelayFrameType.Accepted) {
    throw new RelayProtocolError("type_invalid");
  }
  const role = byteToRole(input.readUInt8(5));
  if (input.readUInt16BE(6) !== 0 || input.readUInt8(9) !== 0) {
    throw new RelayProtocolError("flags_invalid");
  }
  const routeIdLength = input.readUInt8(8);
  const payloadLength = input.readUInt16BE(10);
  const expectedLength = RELAY_CONTROL_HEADER_BYTES + routeIdLength + payloadLength;
  if (input.byteLength < expectedLength) {
    throw new RelayProtocolError("payload_length_invalid");
  }
  if (input.byteLength > expectedLength) {
    throw new RelayProtocolError("trailing_bytes");
  }
  return {
    type,
    role,
    routeIdLength,
    payloadLength,
    bodyOffset: RELAY_CONTROL_HEADER_BYTES + routeIdLength,
  };
}

export function isValidRelayRouteId(routeId: string): boolean {
  return (
    routeId.length >= RELAY_MIN_ROUTE_ID_BYTES &&
    routeId.length <= RELAY_MAX_ROUTE_ID_BYTES &&
    ROUTE_ID_PATTERN.test(routeId)
  );
}

export function encodeJoinFrame(
  role: RelayPeerRole,
  routeId: string,
  credential: Uint8Array,
): Buffer {
  const routeBytes = Buffer.from(routeId, "ascii");
  if (!isValidRelayRouteId(routeId) || routeBytes.toString("ascii") !== routeId) {
    throw new RelayProtocolError("route_id_invalid");
  }
  const credentialBytes = Buffer.from(credential);
  if (
    credentialBytes.byteLength < RELAY_MIN_CREDENTIAL_BYTES ||
    credentialBytes.byteLength > RELAY_MAX_CREDENTIAL_BYTES
  ) {
    throw new RelayProtocolError("credential_length_invalid");
  }
  const header = writeHeader(
    RelayFrameType.Join,
    role,
    routeBytes.byteLength,
    credentialBytes.byteLength,
  );
  return Buffer.concat([header, routeBytes, credentialBytes]);
}

export function decodeJoinFrame(input: Buffer): RelayJoinFrame {
  const parsed = parseHeader(input);
  if (parsed.type !== RelayFrameType.Join) {
    throw new RelayProtocolError("type_invalid");
  }
  if (
    parsed.routeIdLength < RELAY_MIN_ROUTE_ID_BYTES ||
    parsed.routeIdLength > RELAY_MAX_ROUTE_ID_BYTES
  ) {
    throw new RelayProtocolError("route_id_length_invalid");
  }
  if (
    parsed.payloadLength < RELAY_MIN_CREDENTIAL_BYTES ||
    parsed.payloadLength > RELAY_MAX_CREDENTIAL_BYTES
  ) {
    throw new RelayProtocolError("credential_length_invalid");
  }
  const routeId = input
    .subarray(RELAY_CONTROL_HEADER_BYTES, RELAY_CONTROL_HEADER_BYTES + parsed.routeIdLength)
    .toString("ascii");
  if (!isValidRelayRouteId(routeId)) {
    throw new RelayProtocolError("route_id_invalid");
  }
  return {
    role: parsed.role,
    routeId,
    credential: Buffer.from(input.subarray(parsed.bodyOffset)),
  };
}

export function uuidToBytes(value: string): Buffer {
  const compact = value.replaceAll("-", "");
  if (!UUID_BYTES_PATTERN.test(compact)) {
    throw new TypeError("invalid uuid");
  }
  return Buffer.from(compact, "hex");
}

export function bytesToUuid(value: Buffer): string {
  if (value.byteLength !== 16) {
    throw new TypeError("invalid uuid bytes");
  }
  const hex = value.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeAcceptedFrame(input: RelayAcceptedFrame): Buffer {
  if (!Number.isSafeInteger(input.maxFrameBytes) || input.maxFrameBytes <= 0) {
    throw new RangeError("maxFrameBytes must be a positive integer");
  }
  if (!Number.isSafeInteger(input.maxQueuedBytes) || input.maxQueuedBytes <= 0) {
    throw new RangeError("maxQueuedBytes must be a positive integer");
  }
  const connectionId = uuidToBytes(input.connectionId);
  const payload = Buffer.allocUnsafe(24);
  connectionId.copy(payload, 0);
  payload.writeUInt32BE(input.maxFrameBytes, 16);
  payload.writeUInt32BE(input.maxQueuedBytes, 20);
  return Buffer.concat([
    writeHeader(RelayFrameType.Accepted, input.role, 0, payload.byteLength),
    payload,
  ]);
}

export function decodeAcceptedFrame(input: Buffer): RelayAcceptedFrame {
  const parsed = parseHeader(input);
  if (parsed.type !== RelayFrameType.Accepted) {
    throw new RelayProtocolError("type_invalid");
  }
  if (parsed.routeIdLength !== 0 || parsed.payloadLength !== 24) {
    throw new RelayProtocolError("payload_length_invalid");
  }
  return {
    role: parsed.role,
    connectionId: bytesToUuid(input.subarray(parsed.bodyOffset, parsed.bodyOffset + 16)),
    maxFrameBytes: input.readUInt32BE(parsed.bodyOffset + 16),
    maxQueuedBytes: input.readUInt32BE(parsed.bodyOffset + 20),
  };
}

export function newConnectionId(): string {
  return randomUUID();
}

export function connectionIdBytes(value: string): Buffer {
  return uuidToBytes(value);
}
