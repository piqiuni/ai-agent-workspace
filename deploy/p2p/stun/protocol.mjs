import net from "node:net";

export const STUN_HEADER_BYTES = 20;
export const STUN_TRANSACTION_BYTES = 12;
export const STUN_MAGIC_COOKIE = 0x2112a442;
export const STUN_BINDING_REQUEST = 0x0001;
export const STUN_BINDING_RESPONSE = 0x0101;
export const STUN_XOR_MAPPED_ADDRESS = 0x0020;
export const STUN_MAX_FIXED_RESPONSE_BYTES = 44;

export class StunAddressError extends Error {
  constructor() {
    super("invalid_source_address");
    this.name = "StunAddressError";
    this.code = "invalid_source_address";
  }
}

function parseIpv4(address) {
  const parts = address.split(".");
  if (parts.length !== 4) throw new StunAddressError();
  const bytes = parts.map((part) => {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) throw new StunAddressError();
    const value = Number(part);
    if (value < 0 || value > 255) throw new StunAddressError();
    return value;
  });
  return Buffer.from(bytes);
}

function parseIpv6(address) {
  let input = address.toLowerCase();
  if (input.includes(".")) {
    const lastColon = input.lastIndexOf(":");
    if (lastColon < 0) throw new StunAddressError();
    const ipv4 = parseIpv4(input.slice(lastColon + 1));
    const high = ((ipv4[0] << 8) | ipv4[1]).toString(16);
    const low = ((ipv4[2] << 8) | ipv4[3]).toString(16);
    input = `${input.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const halves = input.split("::");
  if (halves.length > 2) throw new StunAddressError();
  const left = halves[0] === "" ? [] : halves[0].split(":");
  const right =
    halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) throw new StunAddressError();
  if (halves.length === 2 && left.length + right.length >= 8) throw new StunAddressError();

  const missing = halves.length === 2 ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) throw new StunAddressError();

  const bytes = Buffer.alloc(16);
  for (let index = 0; index < groups.length; index += 1) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[index])) throw new StunAddressError();
    bytes.writeUInt16BE(Number.parseInt(groups[index], 16), index * 2);
  }

  const mappedIpv4 =
    bytes.subarray(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 0xff &&
    bytes[11] === 0xff;
  if (mappedIpv4) return { family: 4, bytes: Buffer.from(bytes.subarray(12)) };
  return { family: 6, bytes };
}

function normalizeAddress(address) {
  if (typeof address !== "string" || address.length === 0) throw new StunAddressError();
  const withoutZone = address.split("%", 1)[0];
  const version = net.isIP(withoutZone);
  if (version === 4) return { family: 4, bytes: parseIpv4(withoutZone) };
  if (version === 6) return parseIpv6(withoutZone);
  throw new StunAddressError();
}

export function sourceIdentity(address) {
  const normalized = normalizeAddress(address);
  return `${normalized.family}:${normalized.bytes.toString("hex")}`;
}

export function classifyStunDatagram(datagram, amplification) {
  if (!Buffer.isBuffer(datagram)) throw new TypeError("datagram must be a Buffer");
  if (datagram.length > amplification.maxRequestBytes) {
    return { kind: "drop", reason: "oversized", code: "request_too_large" };
  }
  if (datagram.length < STUN_HEADER_BYTES) {
    return { kind: "drop", reason: "malformed", code: "truncated_header" };
  }

  const messageType = datagram.readUInt16BE(0);
  const messageLength = datagram.readUInt16BE(2);
  if ((messageType & 0xc000) !== 0) {
    return { kind: "drop", reason: "malformed", code: "invalid_message_type" };
  }
  if (messageLength % 4 !== 0 || STUN_HEADER_BYTES + messageLength !== datagram.length) {
    return { kind: "drop", reason: "malformed", code: "invalid_message_length" };
  }
  if (datagram.readUInt32BE(4) !== STUN_MAGIC_COOKIE) {
    return { kind: "drop", reason: "malformed", code: "invalid_magic_cookie" };
  }
  if (messageType !== STUN_BINDING_REQUEST) {
    return { kind: "drop", reason: "unsupported", code: "unsupported_message_type" };
  }

  let offset = STUN_HEADER_BYTES;
  let attributeCount = 0;
  while (offset < datagram.length) {
    if (offset + 4 > datagram.length) {
      return { kind: "drop", reason: "malformed", code: "truncated_attribute" };
    }
    attributeCount += 1;
    if (attributeCount > amplification.maxAttributes) {
      return { kind: "drop", reason: "oversized", code: "too_many_attributes" };
    }
    const attributeType = datagram.readUInt16BE(offset);
    const attributeLength = datagram.readUInt16BE(offset + 2);
    const paddedLength = (attributeLength + 3) & ~3;
    if (offset + 4 + paddedLength > datagram.length) {
      return { kind: "drop", reason: "malformed", code: "invalid_attribute_length" };
    }
    if (attributeType < 0x8000) {
      return { kind: "drop", reason: "unsupported", code: "comprehension_required_attribute" };
    }
    offset += 4 + paddedLength;
  }
  if (offset !== datagram.length) {
    return { kind: "drop", reason: "malformed", code: "trailing_bytes" };
  }

  return {
    kind: "binding",
    transactionId: Buffer.from(datagram.subarray(8, STUN_HEADER_BYTES)),
    requestBytes: datagram.length,
  };
}

export function encodeBindingResponse(transactionId, address, port) {
  if (
    !Buffer.isBuffer(transactionId) ||
    transactionId.length !== STUN_TRANSACTION_BYTES ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new TypeError("invalid binding response input");
  }

  const normalized = normalizeAddress(address);
  const valueLength = 4 + normalized.bytes.length;
  const messageLength = 4 + valueLength;
  const response = Buffer.alloc(STUN_HEADER_BYTES + messageLength);
  response.writeUInt16BE(STUN_BINDING_RESPONSE, 0);
  response.writeUInt16BE(messageLength, 2);
  response.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(response, 8);

  response.writeUInt16BE(STUN_XOR_MAPPED_ADDRESS, 20);
  response.writeUInt16BE(valueLength, 22);
  response.writeUInt8(0, 24);
  response.writeUInt8(normalized.family === 4 ? 0x01 : 0x02, 25);
  response.writeUInt16BE(port ^ (STUN_MAGIC_COOKIE >>> 16), 26);

  const mask = Buffer.alloc(16);
  mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  transactionId.copy(mask, 4);
  for (let index = 0; index < normalized.bytes.length; index += 1) {
    response[28 + index] = normalized.bytes[index] ^ mask[index];
  }
  return response;
}
