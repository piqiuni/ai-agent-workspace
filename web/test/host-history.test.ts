import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostHistoryEvent } from '../src/lib/api';
import {
  buildHostHistory,
  hostHistoryEmptyMessage,
  reconnectFailureMessage,
  unresolvedFailureKeys,
} from '../src/lib/hostHistory';
import { translate } from '../src/i18n/store';
import type { Translator } from '../src/i18n/store';
import type { Locale } from '../src/i18n/types';

const tFor = (locale: Locale): Translator['t'] =>
  (key, vars) => translate(locale, key, vars);
const tEn = tFor('en-US');
const tZh = tFor('zh-CN');

const event = (overrides: Partial<HostHistoryEvent> = {}): HostHistoryEvent => ({
  id: 'e1',
  hostId: 'h1',
  hostName: 'Alpha',
  hostKind: 'ssh',
  status: 'offline',
  previousStatus: 'online',
  errorKind: 'unreachable',
  error: null,
  at: 100,
  ...overrides,
});

test('host history keeps failures and only real recoveries', () => {
  const items = buildHostHistory([
    event({ id: 'first', status: 'online', previousStatus: 'unknown', errorKind: null, error: null, at: 10 }),
    event({ id: 'failed', error: 'host could not be reached', at: 20 }),
    event({ id: 'auth', status: 'auth-required', previousStatus: 'offline', errorKind: 'auth-required', error: 'login required', at: 30 }),
    event({ id: 'recovered', status: 'online', previousStatus: 'auth-required', errorKind: null, error: null, at: 40 }),
  ]);

  assert.deepEqual(items.map((item) => item.key), ['recovered', 'auth', 'failed']);
  assert.deepEqual(items.map((item) => item.tone), ['recovery', 'failure', 'failure']);
  assert.equal(items[0]?.label, 'Recovered');
  assert.equal(items[0]?.detail, 'Host connection restored');
  assert.equal(items[1]?.label, 'Login required');
  assert.equal(items[2]?.detail, 'host could not be reached');
});

test('host history classifies stable error kinds without inventing recovery', () => {
  const items = buildHostHistory([
    event({ status: 'offline', error: null, errorKind: 'timeout', at: 1 }),
    event({ status: 'offline', errorKind: 'cli-missing', at: 2 }),
    event({ status: 'offline', errorKind: 'protocol-error', at: 3 }),
    event({ status: 'offline', error: null, errorKind: 'unreachable', at: 4 }),
    event({ status: 'online', previousStatus: 'offline', at: 5 }),
  ]);
  assert.deepEqual(items.map((item) => item.label), ['Recovered', 'Offline', 'Offline', 'Offline', 'Offline']);
  assert.equal(items[1]?.detail, 'Host could not be reached');
  assert.equal(items[2]?.detail, 'Provider rejected the connection');
  assert.equal(items[3]?.detail, 'Codex CLI was not found on the Host');
  assert.equal(items[4]?.detail, 'Host did not respond before the deadline');

  const hostKey = buildHostHistory([
    event({ status: 'auth-required', error: null, errorKind: 'host-key', at: 1 }),
  ]);
  assert.equal(hostKey[0]?.label, 'Host key verification failed');
  assert.equal(
    hostKey[0]?.detail,
    'SSH host key verification failed; verify the host key before reconnecting',
  );
});

test('host history bounds rows and exposes empty-state text', () => {
  const items = buildHostHistory(
    Array.from({ length: 20 }, (_, index) => event({ id: `e${index}`, at: index })),
    4,
  );
  assert.equal(items.length, 4);
  assert.deepEqual(items.map((item) => item.key), ['e19', 'e18', 'e17', 'e16']);
  assert.equal(hostHistoryEmptyMessage([], false), 'No Host failures or recoveries recorded');
  assert.equal(hostHistoryEmptyMessage(null, true), 'Host history is unavailable');
  assert.equal(hostHistoryEmptyMessage(null, false), 'Checking Host history');
});

test('only the newest unresolved failure on an enabled Host is reconnectable', () => {
  const items = buildHostHistory([
    event({ id: 'alpha-failed', hostId: 'alpha', at: 10 }),
    event({ id: 'beta-failed', hostId: 'beta', at: 20 }),
    event({
      id: 'beta-recovered',
      hostId: 'beta',
      status: 'online',
      previousStatus: 'offline',
      errorKind: null,
      error: null,
      at: 30,
    }),
    event({ id: 'gamma-failed', hostId: 'gamma', at: 40 }),
    event({ id: 'alpha-failed-again', hostId: 'alpha', at: 50 }),
  ]);

  assert.deepEqual(unresolvedFailureKeys(items, new Set(['alpha', 'beta', 'gamma'])), [
    'alpha-failed-again',
    'gamma-failed',
  ]);
  assert.deepEqual(unresolvedFailureKeys(items, new Set(['alpha'])), ['alpha-failed-again']);
  assert.deepEqual(unresolvedFailureKeys(items, new Set()), []);
});

test('reconnect feedback distinguishes known failures from generic errors', () => {
  assert.equal(reconnectFailureMessage({ status: 409, code: 'conflict' }), 'Host is disabled');
  assert.equal(reconnectFailureMessage({ kind: 'auth-required' }), 'Login is still required');
  assert.equal(
    reconnectFailureMessage({ kind: 'host-key' }),
    'SSH host key verification still fails',
  );
  assert.equal(reconnectFailureMessage({ kind: 'unreachable' }), 'Host is still unreachable');
  assert.equal(
    reconnectFailureMessage({ kind: 'unknown' }),
    'Host could not be reconnected',
  );
  assert.equal(
    reconnectFailureMessage({ kind: 'internal' }),
    'Host could not be reconnected',
  );
  assert.equal(reconnectFailureMessage({}), 'Host could not be reconnected');
});

test('localized Host history covers labels, details and reconnect feedback', () => {
  const events = [
    event({ id: 'auth', status: 'auth-required', errorKind: 'auth-required', error: null, at: 30 }),
    event({ id: 'recovered', status: 'online', previousStatus: 'auth-required', errorKind: null, error: null, at: 40 }),
    event({ id: 'provider-detail', error: 'provider supplied detail', at: 50 }),
  ];
  const english = buildHostHistory(events, 12, tEn);
  assert.deepEqual(english.map((item) => item.label), ['Offline', 'Recovered', 'Login required']);
  assert.equal(english[0]?.detail, 'provider supplied detail');
  assert.equal(english[1]?.detail, 'Host connection restored');
  assert.equal(english[2]?.detail, 'Provider requires login');

  const chinese = buildHostHistory(events, 12, tZh);
  assert.deepEqual(chinese.map((item) => item.label), ['离线', '已恢复', '需要登录']);
  assert.equal(chinese[0]?.detail, 'provider supplied detail');
  assert.equal(chinese[1]?.detail, 'Host 连接已恢复');
  assert.equal(chinese[2]?.detail, 'Provider 需要登录');

  assert.equal(hostHistoryEmptyMessage(null, true, tEn), 'Host history is unavailable');
  assert.equal(hostHistoryEmptyMessage(null, false, tZh), '正在检查 Host 历史');
  assert.equal(hostHistoryEmptyMessage([], false, tZh), '没有记录 Host 失败或恢复');
  assert.equal(reconnectFailureMessage({ kind: 'timeout' }, tEn), 'Host did not respond');
  assert.equal(reconnectFailureMessage({ kind: 'timeout' }, tZh), 'Host 没有响应');
  assert.equal(
    reconnectFailureMessage({ status: 409, code: 'conflict' }, tZh),
    'Host 已禁用',
  );
  assert.equal(
    reconnectFailureMessage({ kind: 'host-key' }, tZh),
    'SSH Host 密钥仍验证失败',
  );
});
