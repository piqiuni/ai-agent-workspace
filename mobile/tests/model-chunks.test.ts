import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOBILE_MODEL_CHUNK_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHUNKS,
  splitModelText,
} from '../src/features/models/modelChunks';

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function assertBoundedPartition(input: string): void {
  const chunks = splitModelText(input);
  assert.equal(chunks.join(''), input);
  assert.ok(chunks.length >= 1 && chunks.length <= MOBILE_MODEL_PROMPT_MAX_CHUNKS);
  chunks.forEach((chunk, index) => {
    assert.ok(chunk.length > 0);
    assert.ok(chunk.length <= MOBILE_MODEL_CHUNK_CHARS);
    assert.ok(chunk.length < 16 * 1024);
    assert.equal(hasLoneSurrogate(chunk), false);
    const request = {
      v: 1,
      type: 'request',
      requestId: '11111111-1111-4111-8111-111111111111',
      method: 'models.chat.prompt',
      params: {
        promptId: '22222222-2222-4222-8222-222222222222',
        index,
        totalChunks: chunks.length,
        content: chunk,
      },
      operationId: '33333333-3333-4333-8333-333333333333',
    };
    assert.ok(Buffer.byteLength(JSON.stringify(request), 'utf8') < 64 * 1024);
  });
}

test('prompt chunk contract accepts zero, single, maximum, and adversarial surrogate boundaries', () => {
  assert.equal(MOBILE_MODEL_CHUNK_CHARS, 8_192);
  assert.equal(MOBILE_MODEL_PROMPT_MAX_CHARS, 64_000);
  assert.equal(MOBILE_MODEL_PROMPT_MAX_CHUNKS, 8);
  assert.deepEqual(splitModelText(''), ['']);
  assert.deepEqual(splitModelText('a'), ['a']);
  assert.deepEqual(splitModelText('😀'), ['😀']);

  const inputs = [
    'a'.repeat(64_000),
    'a'.repeat(7_999) + '😀' + 'b'.repeat(55_999),
    '😀'.repeat(32_000),
    '"'.repeat(64_000),
    '汉'.repeat(64_000),
    ...[8_191, 16_383, 24_575, 32_767, 40_959, 49_151, 57_343].map(
      (position) =>
        'a'.repeat(position) + '😀' + 'b'.repeat(64_000 - position - 2),
    ),
  ];
  for (const input of inputs) {
    assert.equal(input.length, 64_000);
    assertBoundedPartition(input);
  }
});
