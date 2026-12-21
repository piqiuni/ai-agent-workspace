import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const vectorPath = path.resolve(
  here,
  "../../packages/mobile-e2ee/vectors/noise-ik-v1.json",
);
const vector = JSON.parse(fs.readFileSync(vectorPath, "utf8")) as {
  protocol_version: number;
  noise_protocol: string;
  suite: number;
  prelude_hex: string;
  prologue_hex: string;
  handshake_hash_hex: string;
  handshake_m1_hex: string;
  handshake_m2_hex: string;
  client_payload_hex: string;
  client_frame_hex: string;
  gateway_payload_hex: string;
  gateway_frame_hex: string;
};

function lp(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.alloc(2);
  length.writeUInt16BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function hex(value: string): Buffer {
  return Buffer.from(value, "hex");
}

function expectedPrelude(): Buffer {
  return Buffer.concat([
    Buffer.from("SME1", "ascii"),
    Buffer.from([1, 1, 0, 0]),
    Buffer.alloc(32, 0x66),
  ]);
}

function expectedPrologue(): Buffer {
  const gatewayEpoch = Buffer.alloc(8);
  gatewayEpoch.writeBigUInt64BE(7n);
  const deviceEpoch = Buffer.alloc(8);
  deviceEpoch.writeBigUInt64BE(11n);
  return Buffer.concat([
    Buffer.from("SovrelMobileE2EE/v1\0", "utf8"),
    expectedPrelude(),
    lp("gw:v1:11111111-1111-4111-8111-111111111111"),
    lp("dev:v1:22222222-2222-4222-8222-222222222222"),
    gatewayEpoch,
    deviceEpoch,
    Buffer.alloc(32, 0x31),
    Buffer.from([1]),
    lp("route_0123456789abcdef0123456789abcdef"),
    Buffer.alloc(32, 0x52),
  ]);
}

function assertOuterFrame(value: string, expectedCiphertextBytes: number): void {
  const frame = hex(value);
  assert.equal(frame.readUInt32BE(0), expectedCiphertextBytes);
  assert.equal(frame.length, 4 + expectedCiphertextBytes);
}

test("TypeScript canonical boundary matches the frozen Rust Noise IK vector", () => {
  assert.equal(vector.protocol_version, 1);
  assert.equal(vector.suite, 1);
  assert.equal(
    vector.noise_protocol,
    "Noise_IK_25519_ChaChaPoly_BLAKE2s",
  );
  assert.deepEqual(hex(vector.prelude_hex), expectedPrelude());
  assert.deepEqual(hex(vector.prologue_hex), expectedPrologue());
  assert.equal(hex(vector.handshake_hash_hex).length, 32);
});

test("frozen handshake and encrypted frames retain exact bounded framing", () => {
  assertOuterFrame(vector.handshake_m1_hex, 0x60);
  assertOuterFrame(vector.handshake_m2_hex, 0x30);
  const clientTagBytes = 16;
  const innerHeaderBytes = 12;
  assertOuterFrame(
    vector.client_frame_hex,
    hex(vector.client_payload_hex).length + innerHeaderBytes + clientTagBytes,
  );
  assertOuterFrame(
    vector.gateway_frame_hex,
    hex(vector.gateway_payload_hex).length + innerHeaderBytes + clientTagBytes,
  );
  assert.equal(vector.client_frame_hex.includes(vector.client_payload_hex), false);
  assert.equal(vector.gateway_frame_hex.includes(vector.gateway_payload_hex), false);
});
