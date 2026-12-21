import assert from "node:assert/strict";
import test from "node:test";
import {
  BINARY_TRANSFER_FRAME_HEADER_BYTES,
  BinaryTransferFrameError,
  decodeBinaryTransferFrame,
  encodeBinaryTransferFrame,
} from "../src/binary-frame.js";

const TRANSFER_ID = "00112233-4455-4677-8899-aabbccddeeff";

function bytes(length: number, fill: number): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

function expectCode(
  callback: () => unknown,
  code: BinaryTransferFrameError["code"],
): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof BinaryTransferFrameError);
    assert.equal(error.code, code);
    return true;
  });
}

test("encodes the fixed 64-byte golden header and round-trips payload", () => {
  const sha256 = bytes(32, 0xab);
  const payload = new Uint8Array([1, 2, 3]);
  const offset = 0x00123456789abc;
  const encoded = encodeBinaryTransferFrame({
    transferId: TRANSFER_ID,
    kind: "upload",
    offset,
    sha256,
    payload,
  });
  assert.equal(encoded.length, BINARY_TRANSFER_FRAME_HEADER_BYTES + 3);
  assert.deepEqual([...encoded.slice(0, 4)], [1, 1, 0, 0]);
  assert.deepEqual(
    [...encoded.slice(4, 20)],
    [0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x46, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff],
  );
  assert.deepEqual([...encoded.slice(28, 32)], [0, 0, 0, 3]);
  assert.deepEqual([...encoded.slice(32, 64)], new Array(32).fill(0xab));
  assert.deepEqual([...encoded.slice(64)], [1, 2, 3]);

  const decoded = decodeBinaryTransferFrame(encoded);
  assert.equal(decoded.transferId, TRANSFER_ID);
  assert.equal(decoded.kind, "upload");
  assert.equal(decoded.offset, offset);
  assert.deepEqual([...decoded.sha256], new Array(32).fill(0xab));
  assert.deepEqual([...decoded.payload], [1, 2, 3]);
});

test("round-trips download, empty payload and maximum safe offset", () => {
  const encoded = encodeBinaryTransferFrame({
    transferId: TRANSFER_ID,
    kind: "download",
    offset: Number.MAX_SAFE_INTEGER,
    sha256: bytes(32, 0),
    payload: new Uint8Array(0),
  });
  assert.equal(encoded[1], 2);
  const decoded = decodeBinaryTransferFrame(encoded);
  assert.equal(decoded.kind, "download");
  assert.equal(decoded.offset, Number.MAX_SAFE_INTEGER);
  assert.equal(decoded.payload.length, 0);
});

test("decoder returns owned copies instead of aliases", () => {
  const source = encodeBinaryTransferFrame({
    transferId: TRANSFER_ID,
    kind: "upload",
    offset: 0,
    sha256: bytes(32, 7),
    payload: new Uint8Array([9]),
  });
  const decoded = decodeBinaryTransferFrame(source);
  decoded.payload[0] = 1;
  decoded.sha256[0] = 2;
  assert.equal(source[BINARY_TRANSFER_FRAME_HEADER_BYTES], 9);
  assert.equal(source[32], 7);
});

test("encoder rejects malformed inputs and payloads over the selected limit", () => {
  const valid = {
    transferId: TRANSFER_ID,
    kind: "upload" as const,
    offset: 0,
    sha256: bytes(32, 1),
    payload: new Uint8Array([1]),
  };
  expectCode(() => encodeBinaryTransferFrame({ ...valid, transferId: "bad" }), "invalid_transfer_id");
  expectCode(
    () => encodeBinaryTransferFrame({ ...valid, kind: "chunk" as unknown as "upload" }),
    "invalid_kind",
  );
  expectCode(() => encodeBinaryTransferFrame({ ...valid, offset: -1 }), "invalid_offset");
  expectCode(
    () => encodeBinaryTransferFrame({ ...valid, offset: Number.MAX_SAFE_INTEGER + 1 }),
    "invalid_offset",
  );
  expectCode(() => encodeBinaryTransferFrame({ ...valid, sha256: bytes(31, 1) }), "invalid_digest");
  expectCode(
    () => encodeBinaryTransferFrame({ ...valid, payload: new Uint8Array(5) }, { maxPayloadBytes: 4 }),
    "payload_too_large",
  );
  expectCode(
    () => encodeBinaryTransferFrame(valid, { maxPayloadBytes: -1 }),
    "invalid_options",
  );
});

test("decoder rejects version, kind, reserved bits, truncation, trailing bytes and unsafe offset", () => {
  const encoded = encodeBinaryTransferFrame({
    transferId: TRANSFER_ID,
    kind: "upload",
    offset: 1,
    sha256: bytes(32, 1),
    payload: new Uint8Array([1, 2]),
  });
  const mutate = (index: number, value: number): Uint8Array => {
    const copy = encoded.slice();
    copy[index] = value;
    return copy;
  };
  expectCode(() => decodeBinaryTransferFrame(encoded.slice(0, 63)), "unexpected_eof");
  expectCode(() => decodeBinaryTransferFrame(mutate(0, 2)), "unsupported_version");
  expectCode(() => decodeBinaryTransferFrame(mutate(1, 3)), "invalid_kind");
  expectCode(() => decodeBinaryTransferFrame(mutate(2, 1)), "reserved_nonzero");
  expectCode(
    () => decodeBinaryTransferFrame(encoded, { maxPayloadBytes: 1 }),
    "payload_too_large",
  );
  expectCode(() => decodeBinaryTransferFrame(encoded.slice(0, -1)), "unexpected_eof");
  expectCode(
    () => decodeBinaryTransferFrame(new Uint8Array([...encoded, 0])),
    "trailing_bytes",
  );

  const unsafeOffset = mutate(20, 1);
  expectCode(() => decodeBinaryTransferFrame(unsafeOffset), "invalid_offset");
});
