import assert from "node:assert/strict";
import test from "node:test";
import {
  LengthPrefixedMessageDecoder,
  LengthPrefixedMessageError,
  encodeLengthPrefixedMessage,
} from "../src/length-prefix.js";

function expectCode(
  callback: () => unknown,
  code: LengthPrefixedMessageError["code"],
): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof LengthPrefixedMessageError);
    assert.equal(error.code, code);
    return true;
  });
}

test("encodes u32be length prefix and accepts zero-length frames", () => {
  assert.deepEqual([...encodeLengthPrefixedMessage(new Uint8Array([1, 2, 3]))], [0, 0, 0, 3, 1, 2, 3]);
  assert.deepEqual([...encodeLengthPrefixedMessage(new Uint8Array(0))], [0, 0, 0, 0]);
});

test("incremental decoder handles byte-by-byte fragments and multiple frames", () => {
  const first = encodeLengthPrefixedMessage(new Uint8Array([1, 2, 3]));
  const second = encodeLengthPrefixedMessage(new Uint8Array([4, 5]));
  const combined = new Uint8Array([...first, ...second]);
  const decoder = new LengthPrefixedMessageDecoder(16);
  const output: number[][] = [];

  for (const byte of combined) {
    for (const message of decoder.push(new Uint8Array([byte]))) {
      output.push([...message]);
    }
  }
  assert.deepEqual(output, [[1, 2, 3], [4, 5]]);
  assert.equal(decoder.bufferedBytes, 0);
  decoder.finish();
  assert.equal(decoder.bufferedBytes, 0);
});

test("rejects oversized declarations, truncation, oversized chunks and reuse", () => {
  expectCode(() => encodeLengthPrefixedMessage(new Uint8Array(5), 4), "message_too_large");
  expectCode(() => encodeLengthPrefixedMessage(new Uint8Array(1), 0), "invalid_options");

  const decoder = new LengthPrefixedMessageDecoder(4);
  expectCode(() => decoder.push(new Uint8Array([0, 0, 0, 5])), "message_too_large");

  const truncated = new LengthPrefixedMessageDecoder(4);
  truncated.push(new Uint8Array([0, 0, 0, 2, 9]));
  expectCode(() => truncated.finish(), "truncated_message");

  const bounded = new LengthPrefixedMessageDecoder(4);
  expectCode(() => bounded.push(new Uint8Array(9)), "invalid_chunk");

  const finished = new LengthPrefixedMessageDecoder(4);
  finished.finish();
  expectCode(() => finished.push(new Uint8Array(0)), "decoder_finished");
});
