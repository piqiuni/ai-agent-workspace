import assert from 'node:assert/strict';
import test from 'node:test';

import type { SessionFailure } from '../src/lib/api';
import {
  buildSessionFailures,
  sessionFailuresEmptyMessage,
} from '../src/lib/sessionFailures';
import { translate } from '../src/i18n/store';
import type { Translator } from '../src/i18n/store';
import type { Locale } from '../src/i18n/types';

const tFor = (locale: Locale): Translator['t'] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor('en-US');
const tZh = tFor('zh-CN');

function failure(overrides: Partial<SessionFailure> = {}): SessionFailure {
  return {
    id: 'event-1',
    hostId: 'host-1',
    hostName: 'Build box',
    hostKind: 'ssh',
    threadId: 'thread-1',
    threadTitle: 'Fix the build',
    turnId: 'turn-1',
    status: 'failed',
    errorCode: 'internalServerError',
    error: 'provider terminal failure',
    at: 100,
    ...overrides,
  };
}

test('persisted failures project newest first with stable identity', () => {
  const items = buildSessionFailures([
    failure({ id: 'old', at: 10 }),
    failure({ id: 'new', threadId: 'thread-2', turnId: 'turn-2', at: 20 }),
    failure({ id: 'old-copy', at: 10 }),
  ]);

  assert.deepEqual(items.map((item) => item.key), [
    'host-1:thread-2:turn-2',
    'host-1:thread-1:turn-1',
  ]);
  assert.equal(items[1]?.detail, 'provider terminal failure');
});

test('rows without thread identity are dropped', () => {
  assert.deepEqual(buildSessionFailures([]), []);
  assert.deepEqual(
    buildSessionFailures([failure({ status: 'failed', threadId: '' })]),
    [],
  );
});

test('missing titles and messages stay explicit', () => {
  const [item] = buildSessionFailures([
    failure({ threadTitle: null, error: null, errorCode: null }),
  ]);

  assert.equal(item?.threadTitle, 'Session thread-1');
  assert.equal(item?.detail, 'Turn failed');
  assert.equal(item?.errorCode, null);
});

test('empty messages distinguish loading, unavailable and empty', () => {
  assert.equal(sessionFailuresEmptyMessage([], false), 'No Provider terminal session failures recorded');
  assert.equal(sessionFailuresEmptyMessage(null, true), 'Session failures are unavailable');
  assert.equal(sessionFailuresEmptyMessage(null, false), 'Checking session failures');
});

test('localized session failures cover fallback titles, details and empty states', () => {
  const [english] = buildSessionFailures(
    [failure({ threadTitle: null, error: null, errorCode: null })],
    tEn,
  );
  assert.equal(english?.threadTitle, 'Session thread-1');
  assert.equal(english?.detail, 'Turn failed');

  const [chinese] = buildSessionFailures(
    [failure({ threadTitle: null, error: null, errorCode: null })],
    tZh,
  );
  assert.equal(chinese?.threadTitle, '会话 thread-1');
  assert.equal(chinese?.detail, '回合失败');

  assert.equal(sessionFailuresEmptyMessage(null, true, tZh), '会话失败记录不可用');
  assert.equal(sessionFailuresEmptyMessage(null, false, tEn), 'Checking session failures');
  assert.equal(
    sessionFailuresEmptyMessage([], false, tZh),
    '没有记录 Provider 终端会话失败',
  );
});
