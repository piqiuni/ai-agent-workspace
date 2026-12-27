import assert from 'node:assert/strict';
import test from 'node:test';
import {
  STREAM_DETAIL_ENDED,
  boundTail,
  classifyStreamDetail,
  describeStreamDetail,
  sanitizeTechnicalDetail,
} from '../src/lib/streamNotice.ts';

test('classifies known stream details', () => {
  assert.equal(classifyStreamDetail(STREAM_DETAIL_ENDED), 'ended');
  assert.equal(classifyStreamDetail('Stream unavailable'), 'unavailable');
  assert.equal(classifyStreamDetail('Stream HTTP 403: nope'), 'auth');
  assert.equal(classifyStreamDetail('Stream HTTP 404'), 'missing');
  assert.equal(classifyStreamDetail('Stream HTTP 502'), 'server');
  assert.equal(classifyStreamDetail('Failed to fetch'), 'network');
  assert.equal(classifyStreamDetail('boom'), 'unknown');
  assert.equal(classifyStreamDetail(undefined), 'unknown');
});

test('technical detail is sanitised and bounded', () => {
  assert.equal(sanitizeTechnicalDetail('a\n\tb\u0000c'), 'a b c');
  assert.equal(sanitizeTechnicalDetail('   '), null);
  assert.equal(sanitizeTechnicalDetail('x'.repeat(500))?.length, 200);
  const model = describeStreamDetail('Stream HTTP 500: bad');
  assert.equal(model.descriptionKey, 'console.streamNotice.desc.server');
  assert.equal(model.technical, 'Stream HTTP 500: bad');
});

test('boundTail keeps the newest items', () => {
  assert.deepEqual(boundTail([1, 2, 3, 4], 2), [3, 4]);
  assert.deepEqual(boundTail([1], 5), [1]);
  assert.deepEqual(boundTail([1, 2], 0), []);
});

test('i18n catalogs define every notice description key in zh and en', async () => {
  const zh = (await import('../src/i18n/locales/zh-CN/console.ts')).console as Record<string, string>;
  const en = (await import('../src/i18n/locales/en-US/console.ts')).console as Record<string, string>;
  for (const kind of ['ended', 'unavailable', 'auth', 'missing', 'server', 'network', 'unknown']) {
    const key = `console.streamNotice.desc.${kind}`;
    assert.ok(zh[key], `zh ${key}`);
    assert.ok(en[key], `en ${key}`);
  }
});

