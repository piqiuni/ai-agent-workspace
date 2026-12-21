// Test-only wire vectors for cross-checking the native Relay codecs.
export const RELAY_PATH = '/relay/v1';

const RELAY_PROTOCOL_MAGIC = [0x53, 0x52, 0x4c, 0x31] as const;
const RELAY_CONTROL_HEADER_BYTES = 12;
const RELAY_ACCEPTED_FRAME_BYTES = RELAY_CONTROL_HEADER_BYTES + 24;
const RELAY_MAX_CONTROL_BYTES = 4096;
const RELAY_MIN_ROUTE_ID_BYTES = 16;
const RELAY_MAX_ROUTE_ID_BYTES = 128;
const RELAY_MIN_CREDENTIAL_BYTES = 16;
const RELAY_MAX_CREDENTIAL_BYTES = 2048;
const ROUTE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const UUID_HEX_PATTERN = /^[0-9a-f]{32}$/i;

export const RelayWireFrameType = {
  Join: 1,
  Accepted: 2,
} as const;

export type RelayPeerRole = 'gateway' | 'mobile';

export type RelayWireErrorCode =
  | 'control_too_large'
  | 'magic_invalid'
  | 'type_invalid'
  | 'role_invalid'
  | 'flags_invalid'
  | 'route_id_length_invalid'
  | 'route_id_invalid'
  | 'credential_length_invalid'
  | 'payload_length_invalid'
  | 'trailing_bytes'
  | 'unsupported_binary';

export class RelayWireError extends Error {
  readonly code: RelayWireErrorCode;

  constructor(code: RelayWireErrorCode) {
    super(code);
    this.name = 'RelayWireError';
    this.code = code;
  }
}

export interface RelayJoinFrame {
  readonly role: RelayPeerRole;
  readonly routeId: string;
  readonly credential: Uint8Array;
}

export interface RelayAcceptedFrame {
  readonly role: RelayPeerRole;
  readonly connectionId: string;
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
}

function roleToByte(role: RelayPeerRole): number {
  return role === 'gateway' ? 1 : 2;
}

function byteToRole(value: number): RelayPeerRole {
  if (value === 1) return 'gateway';
  if (value === 2) return 'mobile';
  throw new RelayWireError('role_invalid');
}

function asBytes(input: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(input);
}

function asciiBytes(routeId: string): Uint8Array {
  const output = new Uint8Array(routeId.length);
  for (let index = 0; index < routeId.length; index += 1) {
    const code = routeId.charCodeAt(index);
    if (code > 0x7f) throw new RelayWireError('route_id_invalid');
    output[index] = code;
  }
  return output;
}

function asciiString(input: Uint8Array): string {
  let output = '';
  for (const byte of input) {
    if (byte > 0x7f) throw new RelayWireError('route_id_invalid');
    output += String.fromCharCode(byte);
  }
  return output;
}

function writeHeader(
  type: number,
  role: RelayPeerRole,
  routeIdLength: number,
  payloadLength: number,
): Uint8Array {
  if (
    !Number.isSafeInteger(routeIdLength) ||
    routeIdLength < 0 ||
    routeIdLength > 255 ||
    !Number.isSafeInteger(payloadLength) ||
    payloadLength < 0 ||
    payloadLength > 0xffff
  ) {
    throw new RangeError('relay_header_length_invalid');
  }
  const output = new Uint8Array(RELAY_CONTROL_HEADER_BYTES);
  output.set(RELAY_PROTOCOL_MAGIC, 0);
  output[4] = type;
  output[5] = roleToByte(role);
  output[6] = 0;
  output[7] = 0;
  output[8] = routeIdLength;
  output[9] = 0;
  output[10] = (payloadLength >>> 8) & 0xff;
  output[11] = payloadLength & 0xff;
  return output;
}

function parseHeader(input: Uint8Array): {
  readonly type: number;
  readonly role: RelayPeerRole;
  readonly routeIdLength: number;
  readonly payloadLength: number;
  readonly bodyOffset: number;
} {
  if (input.byteLength > RELAY_MAX_CONTROL_BYTES) {
    throw new RelayWireError('control_too_large');
  }
  if (input.byteLength < RELAY_CONTROL_HEADER_BYTES) {
    throw new RelayWireError('magic_invalid');
  }
  if (
    input[0] !== RELAY_PROTOCOL_MAGIC[0] ||
    input[1] !== RELAY_PROTOCOL_MAGIC[1] ||
    input[2] !== RELAY_PROTOCOL_MAGIC[2] ||
    input[3] !== RELAY_PROTOCOL_MAGIC[3]
  ) {
    throw new RelayWireError('magic_invalid');
  }
  const type = input[4]!;
  if (type !== RelayWireFrameType.Join && type !== RelayWireFrameType.Accepted) {
    throw new RelayWireError('type_invalid');
  }
  const role = byteToRole(input[5]!);
  if (input[6] !== 0 || input[7] !== 0 || input[9] !== 0) {
    throw new RelayWireError('flags_invalid');
  }
  const routeIdLength = input[8]!;
  const payloadLength = (input[10]! << 8) | input[11]!;
  const expectedLength = RELAY_CONTROL_HEADER_BYTES + routeIdLength + payloadLength;
  if (input.byteLength < expectedLength) {
    throw new RelayWireError('payload_length_invalid');
  }
  if (input.byteLength > expectedLength) {
    throw new RelayWireError('trailing_bytes');
  }
  return {
    type,
    role,
    routeIdLength,
    payloadLength,
    bodyOffset: RELAY_CONTROL_HEADER_BYTES + routeIdLength,
  };
}

export function isValidRelayRouteId(value: string): boolean {
  return (
    value.length >= RELAY_MIN_ROUTE_ID_BYTES &&
    value.length <= RELAY_MAX_ROUTE_ID_BYTES &&
    ROUTE_ID_PATTERN.test(value)
  );
}

export function encodeRelayJoinFrame(
  role: RelayPeerRole,
  routeId: string,
  credential: Uint8Array,
): Uint8Array {
  if (!isValidRelayRouteId(routeId)) throw new RelayWireError('route_id_invalid');
  if (
    credential.byteLength < RELAY_MIN_CREDENTIAL_BYTES ||
    credential.byteLength > RELAY_MAX_CREDENTIAL_BYTES
  ) {
    throw new RelayWireError('credential_length_invalid');
  }
  const route = asciiBytes(routeId);
  const header = writeHeader(
    RelayWireFrameType.Join,
    role,
    route.byteLength,
    credential.byteLength,
  );
  const output = new Uint8Array(header.byteLength + route.byteLength + credential.byteLength);
  output.set(header, 0);
  output.set(route, header.byteLength);
  output.set(credential, header.byteLength + route.byteLength);
  return output;
}

export function decodeRelayJoinFrame(
  input: ArrayBuffer | ArrayBufferView,
): RelayJoinFrame {
  const bytes = asBytes(input);
  const parsed = parseHeader(bytes);
  if (parsed.type !== RelayWireFrameType.Join) throw new RelayWireError('type_invalid');
  if (
    parsed.routeIdLength < RELAY_MIN_ROUTE_ID_BYTES ||
    parsed.routeIdLength > RELAY_MAX_ROUTE_ID_BYTES
  ) {
    throw new RelayWireError('route_id_length_invalid');
  }
  if (
    parsed.payloadLength < RELAY_MIN_CREDENTIAL_BYTES ||
    parsed.payloadLength > RELAY_MAX_CREDENTIAL_BYTES
  ) {
    throw new RelayWireError('credential_length_invalid');
  }
  const routeId = asciiString(
    bytes.subarray(RELAY_CONTROL_HEADER_BYTES, RELAY_CONTROL_HEADER_BYTES + parsed.routeIdLength),
  );
  if (!isValidRelayRouteId(routeId)) throw new RelayWireError('route_id_invalid');
  return {
    role: parsed.role,
    routeId,
    credential: Uint8Array.from(bytes.subarray(parsed.bodyOffset)),
  };
}

function uuidToBytes(value: string): Uint8Array {
  const compact = value.replaceAll('-', '');
  if (!UUID_HEX_PATTERN.test(compact)) throw new TypeError('invalid_uuid');
  const output = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    output[index] = Number.parseInt(compact.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

function bytesToUuid(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new TypeError('invalid_uuid_bytes');
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeRelayAcceptedFrame(input: {
  readonly role: RelayPeerRole;
  readonly connectionId: string;
  readonly maxFrameBytes: number;
  readonly maxQueuedBytes: number;
}): Uint8Array {
  if (
    !Number.isSafeInteger(input.maxFrameBytes) ||
    input.maxFrameBytes <= 0 ||
    input.maxFrameBytes > 0xffffffff ||
    !Number.isSafeInteger(input.maxQueuedBytes) ||
    input.maxQueuedBytes <= 0 ||
    input.maxQueuedBytes > 0xffffffff
  ) {
    throw new RangeError('relay_limit_invalid');
  }
  const connectionId = uuidToBytes(input.connectionId);
  const payload = new Uint8Array(24);
  payload.set(connectionId, 0);
  const view = new DataView(payload.buffer);
  view.setUint32(16, input.maxFrameBytes, false);
  view.setUint32(20, input.maxQueuedBytes, false);
  const header = writeHeader(RelayWireFrameType.Accepted, input.role, 0, payload.byteLength);
  const output = new Uint8Array(header.byteLength + payload.byteLength);
  output.set(header, 0);
  output.set(payload, header.byteLength);
  return output;
}

export function decodeRelayAcceptedFrame(
  input: ArrayBuffer | ArrayBufferView,
): RelayAcceptedFrame {
  const bytes = asBytes(input);
  const parsed = parseHeader(bytes);
  if (parsed.type !== RelayWireFrameType.Accepted) throw new RelayWireError('type_invalid');
  if (parsed.routeIdLength !== 0 || parsed.payloadLength !== 24) {
    throw new RelayWireError('payload_length_invalid');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + parsed.bodyOffset, 24);
  const connectionId = bytesToUuid(bytes.subarray(parsed.bodyOffset, parsed.bodyOffset + 16));
  const maxFrameBytes = view.getUint32(16, false);
  const maxQueuedBytes = view.getUint32(20, false);
  if (
    bytes.byteLength !== RELAY_ACCEPTED_FRAME_BYTES ||
    maxFrameBytes < RELAY_MAX_CONTROL_BYTES ||
    maxQueuedBytes <= 0
  ) {
    throw new RelayWireError('payload_length_invalid');
  }
  return { role: parsed.role, connectionId, maxFrameBytes, maxQueuedBytes };
}
