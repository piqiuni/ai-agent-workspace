import {
  P2P_SIGNALING_HEADER_BYTES,
  P2P_SIGNALING_MAGIC,
  P2P_SIGNALING_MAX_PAYLOAD_BYTES,
  P2P_SIGNALING_VERSION,
  RelayP2PSignalingFrameType,
  RelayP2PSignalingRejectCode,
  type P2PRole,
  type RelayP2PSignalingFrameTypeValue,
  type RelayP2PSignalingRejectCodeValue,
} from "./constants.js";

export type RelayP2PSignalingDecodeResult =
  | { readonly kind: "data" }
  | {
      readonly kind: "invalid";
      readonly reason:
        | "truncated_header"
        | "version_invalid"
        | "type_invalid"
        | "flags_invalid"
        | "payload_too_large"
        | "length_invalid"
        | "role_invalid"
        | "trailing_bytes";
    }
  | {
      readonly kind: "envelope";
      readonly role: P2PRole;
      readonly payloadLength: number;
    }
  | {
      readonly kind: "reject";
      readonly role: P2PRole;
      readonly code: RelayP2PSignalingRejectCodeValue;
    };

function roleToByte(role: P2PRole): number {
  return role === "gateway" ? 1 : 2;
}

function byteToRole(value: number): P2PRole | null {
  if (value === 1) return "gateway";
  if (value === 2) return "mobile";
  return null;
}

function hasSignalingMagic(frame: Buffer): boolean {
  return (
    frame.byteLength >= P2P_SIGNALING_MAGIC.length &&
    frame[0] === P2P_SIGNALING_MAGIC[0] &&
    frame[1] === P2P_SIGNALING_MAGIC[1] &&
    frame[2] === P2P_SIGNALING_MAGIC[2] &&
    frame[3] === P2P_SIGNALING_MAGIC[3]
  );
}

export function looksLikeRelayP2PSignalingFrame(frame: Buffer): boolean {
  return hasSignalingMagic(frame);
}

export function encodeRelayP2PSignalingEnvelope(role: P2PRole, ciphertext: Uint8Array): Buffer {
  const payload = Buffer.from(ciphertext);
  if (payload.byteLength === 0 || payload.byteLength > P2P_SIGNALING_MAX_PAYLOAD_BYTES) {
    throw new RangeError("p2p signaling payload length is invalid");
  }
  const header = Buffer.allocUnsafe(P2P_SIGNALING_HEADER_BYTES);
  header[0] = P2P_SIGNALING_MAGIC[0];
  header[1] = P2P_SIGNALING_MAGIC[1];
  header[2] = P2P_SIGNALING_MAGIC[2];
  header[3] = P2P_SIGNALING_MAGIC[3];
  header[4] = P2P_SIGNALING_VERSION;
  header[5] = RelayP2PSignalingFrameType.Envelope;
  header[6] = roleToByte(role);
  header[7] = 0;
  header.writeUInt32BE(payload.byteLength, 8);
  return Buffer.concat([header, payload]);
}

export function encodeRelayP2PSignalingReject(
  role: P2PRole,
  code: RelayP2PSignalingRejectCodeValue,
): Buffer {
  if (!isRelayP2PSignalingRejectCode(code)) {
    throw new RangeError("p2p signaling reject code is invalid");
  }
  const frame = Buffer.allocUnsafe(P2P_SIGNALING_HEADER_BYTES + 1);
  frame[0] = P2P_SIGNALING_MAGIC[0];
  frame[1] = P2P_SIGNALING_MAGIC[1];
  frame[2] = P2P_SIGNALING_MAGIC[2];
  frame[3] = P2P_SIGNALING_MAGIC[3];
  frame[4] = P2P_SIGNALING_VERSION;
  frame[5] = RelayP2PSignalingFrameType.Reject;
  frame[6] = roleToByte(role);
  frame[7] = 0;
  frame.writeUInt32BE(1, 8);
  frame[P2P_SIGNALING_HEADER_BYTES] = code;
  return frame;
}

export function isRelayP2PSignalingRejectCode(
  value: unknown,
): value is RelayP2PSignalingRejectCodeValue {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= RelayP2PSignalingRejectCode.InvalidFrame &&
    value <= RelayP2PSignalingRejectCode.ServiceUnavailable
  );
}

export function decodeRelayP2PSignalingFrame(frame: Buffer): RelayP2PSignalingDecodeResult {
  if (!Buffer.isBuffer(frame)) throw new TypeError("p2p signaling frame must be a Buffer");
  if (!hasSignalingMagic(frame)) return { kind: "data" };
  if (frame.byteLength < P2P_SIGNALING_HEADER_BYTES) {
    return { kind: "invalid", reason: "truncated_header" };
  }
  if (frame[4] !== P2P_SIGNALING_VERSION) {
    return { kind: "invalid", reason: "version_invalid" };
  }
  const type = frame[5] as RelayP2PSignalingFrameTypeValue;
  if (
    type !== RelayP2PSignalingFrameType.Envelope &&
    type !== RelayP2PSignalingFrameType.Reject
  ) {
    return { kind: "invalid", reason: "type_invalid" };
  }
  if (frame[7] !== 0) return { kind: "invalid", reason: "flags_invalid" };
  const role = byteToRole(frame[6]!);
  if (!role) return { kind: "invalid", reason: "role_invalid" };
  const payloadLength = frame.readUInt32BE(8);
  const expectedLength = P2P_SIGNALING_HEADER_BYTES + payloadLength;
  if (frame.byteLength < expectedLength) return { kind: "invalid", reason: "length_invalid" };
  if (frame.byteLength > expectedLength) return { kind: "invalid", reason: "trailing_bytes" };

  if (type === RelayP2PSignalingFrameType.Envelope) {
    if (payloadLength > P2P_SIGNALING_MAX_PAYLOAD_BYTES) {
      return { kind: "invalid", reason: "payload_too_large" };
    }
    if (payloadLength === 0) return { kind: "invalid", reason: "length_invalid" };
    return { kind: "envelope", role, payloadLength };
  }
  if (payloadLength !== 1) return { kind: "invalid", reason: "length_invalid" };
  const code = frame[P2P_SIGNALING_HEADER_BYTES]!;
  if (!isRelayP2PSignalingRejectCode(code)) {
    return { kind: "invalid", reason: "type_invalid" };
  }
  return { kind: "reject", role, code };
}
