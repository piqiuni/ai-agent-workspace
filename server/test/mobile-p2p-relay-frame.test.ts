import assert from "node:assert/strict";
import test from "node:test";

import {
  RELAY_P2P_SIGNALING_HEADER_BYTES,
  RELAY_P2P_SIGNALING_MAX_FRAME_BYTES,
  RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES,
  RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES,
  decodeRelayP2pSignalingFrame,
  encodeRelayP2pSignalingEnvelope,
  looksLikeRelayP2pSignalingFrame,
} from "../src/mobile/p2p/relaySignalingFrame.js";

test("Relay P2P signaling frames preserve the 65,536-byte ciphertext bound", () => {
  assert.equal(RELAY_P2P_SIGNALING_MAX_FRAME_BYTES, 65_548);
  assert.equal(RELAY_P2P_SIGNALING_MAX_PLAINTEXT_BYTES, 65_504);
  const payload = Uint8Array.from({ length: RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES }, (_, i) =>
    i & 0xff,
  );
  const frame = encodeRelayP2pSignalingEnvelope("gateway", payload);
  assert.equal(frame.byteLength, RELAY_P2P_SIGNALING_MAX_FRAME_BYTES);
  assert.equal(looksLikeRelayP2pSignalingFrame(frame), true);
  const decoded = decodeRelayP2pSignalingFrame(frame);
  assert.equal(decoded.kind, "envelope");
  if (decoded.kind !== "envelope") return;
  assert.equal(decoded.role, "gateway");
  assert.equal(decoded.payload.byteLength, RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES);
  assert.throws(
    () => encodeRelayP2pSignalingEnvelope("mobile", new Uint8Array(65_537)),
    /relay_p2p_signaling_payload_invalid/u,
  );
});

test("Relay P2P signaling decoder separates data frames and rejects malformed envelopes", () => {
  assert.deepEqual(
    decodeRelayP2pSignalingFrame(Uint8Array.of(0x00, 0x00, 0x01, 0x00)),
    { kind: "data" },
  );
  const valid = encodeRelayP2pSignalingEnvelope("mobile", Uint8Array.of(1, 2, 3));
  const truncated = valid.subarray(0, valid.byteLength - 1);
  assert.deepEqual(decodeRelayP2pSignalingFrame(truncated), { kind: "invalid" });
  const wrongRole = Uint8Array.from(valid);
  wrongRole[6] = 9;
  assert.deepEqual(decodeRelayP2pSignalingFrame(wrongRole), { kind: "invalid" });
  const trailing = new Uint8Array(valid.byteLength + 1);
  trailing.set(valid);
  trailing[trailing.byteLength - 1] = 0;
  assert.deepEqual(decodeRelayP2pSignalingFrame(trailing), { kind: "invalid" });
  assert.equal(RELAY_P2P_SIGNALING_HEADER_BYTES, 12);
});
