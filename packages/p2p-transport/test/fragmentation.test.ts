import assert from "node:assert/strict";
import test from "node:test";
import {
  FRAGMENT_LIMITS,
  FragmentReassembler,
  MAX_APPLICATION_PAYLOAD_BYTES,
  MAX_LOGICAL_MESSAGE_BYTES,
  MAX_NOISE_MESSAGE_BYTES,
  MAX_NOISE_OUTER_FRAME_BYTES,
  P2pContractError,
  PRIMARY_TRANSPORT_PROFILE,
  WERIFT_FALLBACK_TRANSPORT_PROFILE,
  bytesToHex,
  decodeFragmentPayload,
  encodeFragmentPayload,
  inspectNoiseOuterFrame,
  minimumFragmentCount,
  parseTransportProfile,
  planFragments,
  validateDataChannelNoiseFrame,
  validateNoiseHandshakeFrame,
  writeU32be,
} from "../src/index.js";
import type { FragmentHeader } from "../src/index.js";
import { loadGolden, sha256 } from "./fixtures.js";

function expectCode(callback: () => unknown, code: P2pContractError["code"]): void {
  assert.throws(callback, (error: unknown) => {
    assert.ok(error instanceof P2pContractError);
    assert.equal(error.code, code);
    return true;
  });
}

function syntheticOuterFrame(applicationPayloadLength: number): Uint8Array {
  const noiseMessageLength = applicationPayloadLength + 12 + 16;
  const frame = new Uint8Array(noiseMessageLength + 4);
  writeU32be(frame, 0, noiseMessageLength);
  return frame;
}

function digestVerifier(message: Uint8Array, expected: string): boolean {
  return bytesToHex(sha256(message)) === expected;
}

test("Noise record boundaries are exactly 65,507 / 65,535 / 65,539 bytes", () => {
  assert.equal(MAX_APPLICATION_PAYLOAD_BYTES, 65_507);
  assert.equal(MAX_NOISE_MESSAGE_BYTES, 65_535);
  assert.equal(MAX_NOISE_OUTER_FRAME_BYTES, 65_539);
  assert.equal(FRAGMENT_LIMITS.fragmentHeaderBytes, 68);
  assert.equal(FRAGMENT_LIMITS.maxFragmentPayloadBytes, 65_439);
  assert.equal(FRAGMENT_LIMITS.maxLogicalMessageBytes, 524_288);
  assert.equal(FRAGMENT_LIMITS.maxFragments, 16);

  const primary = parseTransportProfile(PRIMARY_TRANSPORT_PROFILE);
  const fallback = parseTransportProfile(WERIFT_FALLBACK_TRANSPORT_PROFILE);
  const max = syntheticOuterFrame(65_507);
  assert.equal(max.length, 65_539);
  assert.deepEqual(inspectNoiseOuterFrame(max), {
    outerFrameLength: 65_539,
    noiseMessageLength: 65_535,
    applicationPayloadLength: 65_507,
  });
  assert.equal(validateDataChannelNoiseFrame(max, primary).applicationPayloadLength, 65_507);
  expectCode(() => validateDataChannelNoiseFrame(max, fallback), "frame_too_long");

  const fallbackMax = syntheticOuterFrame(65_504);
  assert.equal(fallbackMax.length, 65_536);
  assert.equal(validateDataChannelNoiseFrame(fallbackMax, primary).applicationPayloadLength, 65_504);
  assert.equal(validateDataChannelNoiseFrame(fallbackMax, fallback).applicationPayloadLength, 65_504);

  const overByOne = syntheticOuterFrame(65_508);
  assert.equal(overByOne.length, 65_540);
  expectCode(() => inspectNoiseOuterFrame(overByOne), "frame_too_long");
  expectCode(() => inspectNoiseOuterFrame(max.slice(0, -1)), "length_mismatch");
  expectCode(
    () => inspectNoiseOuterFrame(new Uint8Array([...max, 0])),
    "length_mismatch",
  );
  expectCode(
    () => inspectNoiseOuterFrame(new Uint8Array([...fallbackMax, ...fallbackMax])),
    "length_mismatch",
  );
  expectCode(() => inspectNoiseOuterFrame(new Uint8Array(3)), "frame_too_short");
  assert.equal(validateNoiseHandshakeFrame(new Uint8Array(4_096)), 4_096);
  expectCode(() => validateNoiseHandshakeFrame(new Uint8Array(4_097)), "frame_too_long");
  expectCode(() => validateNoiseHandshakeFrame(new Uint8Array(0)), "frame_too_short");
});

test("p2p-payload-v1 golden header fixes magic, widths, endianness, reserved bits and SHA-256", () => {
  const golden = loadGolden();
  const logical = Uint8Array.of(0, 1, 2, 3, 4, 5);
  const digest = bytesToHex(sha256(logical));
  const header: FragmentHeader = {
    version: 1,
    kind: "binary",
    messageSeq: 1,
    fragmentIndex: 0,
    fragmentCount: 2,
    logicalLength: 6,
    fragmentOffset: 0,
    logicalMessageSha256: digest,
  };
  const encoded = encodeFragmentPayload(header, logical.slice(0, 3));
  assert.equal(bytesToHex(encoded.bytes), golden.fragment.headerAndPayloadHex);
  assert.equal(encoded.noiseOuterFrameLength, 68 + 3 + 28 + 4);
  const decoded = decodeFragmentPayload(encoded.bytes);
  assert.deepEqual(decoded.header, header);
  assert.deepEqual([...decoded.payload], [0, 1, 2]);

  const wrongVersion = encoded.bytes.slice();
  wrongVersion[4] = 2;
  expectCode(() => decodeFragmentPayload(wrongVersion), "unsupported_version");
  const unknownKind = encoded.bytes.slice();
  unknownKind[5] = 9;
  expectCode(() => decodeFragmentPayload(unknownKind), "unknown_kind");
  const reservedFlags = encoded.bytes.slice();
  reservedFlags[7] = 1;
  expectCode(() => decodeFragmentPayload(reservedFlags), "reserved_nonzero");
  const reservedTail = encoded.bytes.slice();
  reservedTail[10] = 1;
  expectCode(() => decodeFragmentPayload(reservedTail), "reserved_nonzero");
  expectCode(() => decodeFragmentPayload(encoded.bytes.slice(0, 67)), "frame_too_short");
});

test("fragment metadata rejects over-limit lengths, counts, offsets and inconsistent final sizes", () => {
  const logical = Uint8Array.of(1, 2, 3, 4, 5, 6);
  const digest = bytesToHex(sha256(logical));
  const base: FragmentHeader = {
    version: 1,
    kind: "json",
    messageSeq: 1,
    fragmentIndex: 0,
    fragmentCount: 2,
    logicalLength: 6,
    fragmentOffset: 0,
    logicalMessageSha256: digest,
  };
  expectCode(
    () => encodeFragmentPayload({ ...base, logicalLength: MAX_LOGICAL_MESSAGE_BYTES + 1 }, logical.slice(0, 3)),
    "logical_message_too_large",
  );
  expectCode(
    () => encodeFragmentPayload({ ...base, fragmentCount: 17 }, logical.slice(0, 3)),
    "fragment_count_exceeded",
  );
  expectCode(
    () => encodeFragmentPayload({ ...base, fragmentIndex: 2 }, logical.slice(0, 3)),
    "fragment_out_of_order",
  );
  expectCode(
    () => encodeFragmentPayload({ ...base, fragmentOffset: 6 }, logical.slice(0, 3)),
    "fragment_out_of_order",
  );
  expectCode(
    () => encodeFragmentPayload({ ...base, fragmentOffset: 5 }, logical.slice(0, 3)),
    "fragment_out_of_order",
  );
  expectCode(
    () =>
      encodeFragmentPayload(
        { ...base, fragmentIndex: 1, fragmentOffset: 3 },
        logical.slice(3, 5),
      ),
    "length_mismatch",
  );
  expectCode(
    () =>
      encodeFragmentPayload(
        { ...base, fragmentIndex: 0, fragmentOffset: 0 },
        logical.slice(0, 6),
      ),
    "length_mismatch",
  );
  expectCode(
    () =>
      encodeFragmentPayload(
        { ...base, fragmentCount: 1, fragmentIndex: 0 },
        new Uint8Array(FRAGMENT_LIMITS.maxFragmentPayloadBytes + 1),
      ),
    "frame_too_long",
  );
  expectCode(() => planFragments("binary", 1, new Uint8Array(0), digest), "logical_message_too_large");
  assert.equal(minimumFragmentCount(524_288), 9);
  expectCode(
    () => planFragments("binary", 1, logical, digest, 7),
    "out_of_range",
  );
  expectCode(
    () => planFragments("binary", 1, logical, digest, 17),
    "fragment_count_exceeded",
  );
});

test("maximum 512 KiB logical messages fragment and reassemble within Noise bounds", () => {
  const logical = new Uint8Array(524_288);
  for (let index = 0; index < logical.length; index += 1) logical[index] = index & 0xff;
  const digest = bytesToHex(sha256(logical));
  const fragments = planFragments("binary", 1, logical, digest);
  assert.equal(fragments.length, 9);
  for (const fragment of fragments) {
    assert.ok(fragment.noiseApplicationPayloadLength <= 65_507);
    assert.ok(fragment.noiseOuterFrameLength <= 65_539);
  }
  const reassembler = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  let result;
  for (let index = 0; index < fragments.length; index += 1) {
    result = reassembler.push(fragments[index]!.bytes);
    assert.equal(result === undefined, index < fragments.length - 1);
  }
  assert.ok(result);
  assert.equal(result.messageSeq, 1);
  assert.equal(result.kind, "binary");
  assert.equal(result.logicalMessage.length, 524_288);
  assert.deepEqual(result.logicalMessage, logical);
  assert.equal(reassembler.nextMessageSeq, 2);
  reassembler.finish();

  const sixteen = planFragments("json", 2, new TextEncoder().encode("0123456789abcdef"), bytesToHex(sha256(new TextEncoder().encode("0123456789abcdef"))), 16);
  assert.equal(sixteen.length, 16);
  for (const fragment of sixteen) assert.equal(fragment.fragmentPayloadLength, 1);
});

test("reassembly closes on gaps, duplicates, out-of-order offsets, metadata changes and bad digests", () => {
  const logical = Uint8Array.of(10, 11, 12, 13, 14, 15);
  const digest = bytesToHex(sha256(logical));
  const fragments = planFragments("binary", 1, logical, digest, 2);

  const gap = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  expectCode(() => gap.push(fragments[1]!.bytes), "fragment_gap");
  assert.equal(gap.failed, true);
  expectCode(() => gap.push(fragments[0]!.bytes), "basic_constraint_violation");

  const duplicate = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  assert.equal(duplicate.push(fragments[0]!.bytes), undefined);
  expectCode(() => duplicate.push(fragments[0]!.bytes), "fragment_duplicate");

  const eight = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  const eightPlan = planFragments("binary", 1, eight, bytesToHex(sha256(eight)), 3);
  const step = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  assert.equal(step.push(eightPlan[0]!.bytes), undefined);
  const badOffsetHeader: FragmentHeader = {
    ...eightPlan[1]!.header,
    fragmentOffset: 4,
  };
  const badOffset = encodeFragmentPayload(badOffsetHeader, Uint8Array.of(4, 5, 6));
  expectCode(() => step.push(badOffset.bytes), "fragment_out_of_order");

  const mismatch = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  assert.equal(mismatch.push(eightPlan[0]!.bytes), undefined);
  const other = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9);
  const otherPlan = planFragments("binary", 1, other, bytesToHex(sha256(other)), 3);
  expectCode(() => mismatch.push(otherPlan[1]!.bytes), "fragment_metadata_mismatch");

  const badDigest = "00".repeat(32);
  const wrongDigestPlan = planFragments("binary", 1, logical, badDigest, 2);
  const wrongDigest = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  assert.equal(wrongDigest.push(wrongDigestPlan[0]!.bytes), undefined);
  expectCode(() => wrongDigest.push(wrongDigestPlan[1]!.bytes), "digest_verification_failed");

  const wrongFirstSeq = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  const seq2Plan = planFragments("binary", 2, logical, digest, 2);
  expectCode(() => wrongFirstSeq.push(seq2Plan[0]!.bytes), "sequence_out_of_order");

  const unfinished = new FragmentReassembler({ verifyLogicalMessageSha256: digestVerifier });
  assert.equal(unfinished.push(fragments[0]!.bytes), undefined);
  expectCode(() => unfinished.finish(), "fragment_gap");
  assert.equal(unfinished.failed, true);
  expectCode(() => unfinished.push(fragments[1]!.bytes), "basic_constraint_violation");
  expectCode(() => unfinished.finish(), "basic_constraint_violation");
});
