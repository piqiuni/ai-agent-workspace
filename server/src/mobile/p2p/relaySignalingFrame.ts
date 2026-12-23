import type { P2pRole } from "@sovrel/p2p-transport";

// Mirrors the opaque Relay `p2p_signaling` channel framing from #463.
export const RELAY_P2P_SIGNALING_VERSION = 1 as const;
export const RELAY_P2P_SIGNALING_HEADER_BYTES = 12;
export const RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES = 64 * 1024;
export const RELAY_P2P_SIGNALING_MAX_FRAME_BYTES =
  RELAY_P2P_SIGNALING_HEADER_BYTES + RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES;
// One Relay Noise outer frame adds 32 bytes (4-byte length, 12-byte record
// header, 16-byte AEAD tag) around its plaintext.
export const RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES =
  RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES - 32;

const MAGIC = Object.freeze([0x53, 0x52, 0x50, 0x31] as const);
const FRAME_ENVELOPE = 1;
const FRAME_REJECT = 2;

export type RelayP2pSignalingDecodeResult =
  | { readonly kind: "data" }
  | { readonly kind: "invalid" }
  | { readonly kind: "reject"; readonly role: P2pRole; readonly code: number }
  | {
      readonly kind: "envelope";
      readonly role: P2pRole;
      readonly payload: Uint8Array;
    };

export function looksLikeRelayP2pSignalingFrame(frame: Uint8Array): boolean {
  return (
    frame.byteLength >= MAGIC.length &&
    frame[0] === MAGIC[0] &&
    frame[1] === MAGIC[1] &&
    frame[2] === MAGIC[2] &&
    frame[3] === MAGIC[3]
  );
}

export function encodeRelayP2pSignalingEnvelope(
  role: P2pRole,
  ciphertext: Uint8Array,
): Uint8Array {
  if (
    !(ciphertext instanceof Uint8Array) ||
    ciphertext.byteLength < 1 ||
    ciphertext.byteLength > RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES
  ) {
    throw new RangeError("relay_p2p_signaling_payload_invalid");
  }
  const frame = Buffer.allocUnsafe(
    RELAY_P2P_SIGNALING_HEADER_BYTES + ciphertext.byteLength,
  );
  MAGIC.forEach((byte, index) => {
    frame[index] = byte;
  });
  frame[4] = RELAY_P2P_SIGNALING_VERSION;
  frame[5] = FRAME_ENVELOPE;
  frame[6] = role === "gateway" ? 1 : 2;
  frame[7] = 0;
  frame.writeUInt32BE(ciphertext.byteLength, 8);
  Buffer.from(ciphertext).copy(frame, RELAY_P2P_SIGNALING_HEADER_BYTES);
  return Uint8Array.from(frame);
}

export function decodeRelayP2pSignalingFrame(
  frame: Uint8Array,
): RelayP2pSignalingDecodeResult {
  if (!(frame instanceof Uint8Array)) return { kind: "invalid" };
  if (!looksLikeRelayP2pSignalingFrame(frame)) return { kind: "data" };
  if (frame.byteLength < RELAY_P2P_SIGNALING_HEADER_BYTES) {
    return { kind: "invalid" };
  }
  if (frame[4] !== RELAY_P2P_SIGNALING_VERSION || frame[7] !== 0) {
    return { kind: "invalid" };
  }
  const role = frame[6] === 1 ? "gateway" : frame[6] === 2 ? "mobile" : null;
  if (!role) return { kind: "invalid" };
  const view = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  const payloadLength = view.readUInt32BE(8);
  if (view.byteLength !== RELAY_P2P_SIGNALING_HEADER_BYTES + payloadLength) {
    return { kind: "invalid" };
  }
  if (frame[5] === FRAME_REJECT) {
    if (payloadLength !== 1 || frame[12]! < 1 || frame[12]! > 6) {
      return { kind: "invalid" };
    }
    return { kind: "reject", role, code: frame[12]! };
  }
  if (
    frame[5] !== FRAME_ENVELOPE ||
    payloadLength < 1 ||
    payloadLength > RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES
  ) {
    return { kind: "invalid" };
  }
  return {
    kind: "envelope",
    role,
    payload: Uint8Array.from(
      view.subarray(RELAY_P2P_SIGNALING_HEADER_BYTES),
    ),
  };
}
