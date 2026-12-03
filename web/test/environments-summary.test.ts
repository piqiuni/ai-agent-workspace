import assert from 'node:assert/strict';
import test from 'node:test';

import type { Host, HostTelemetry } from '../src/lib/api';
import {
  batchItems,
  effectiveTelemetryStatus,
  environmentCounts,
  environmentSummaryLabel,
  hostTrouble,
  probeSummary,
  resourceMetrics,
  telemetryTargets,
} from '../src/lib/environmentsSummary';

const host = (
  id: string,
  status: Host['status'],
  overrides: Partial<Host> = {},
): Host => ({
  id,
  name: id,
  kind: 'ssh',
  status,
  lastSeenAt: null,
  error: null,
  serverVersion: null,
  ...overrides,
});

const telemetry = (overrides: Partial<HostTelemetry> = {}): HostTelemetry => ({
  status: 'fresh',
  sampledAt: 1_700_000_000_000,
  expiresAt: 1_700_000_015_000,
  cpuPercent: 12.4,
  load1: 0.5,
  cpuCount: 8,
  memory: { usedBytes: 4 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, percent: 25 },
  disk: { mount: '/', usedBytes: 60 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, percent: 60 },
  gpu: null,
  error: null,
  ...overrides,
});

test('environment counts separate online, attention and disabled hosts', () => {
  const counts = environmentCounts([
    host('a', 'online'),
    host('b', 'offline'),
    host('c', 'auth-required'),
    host('d', 'online', { enabled: false }),
    host('e', 'disabled'),
  ]);
  assert.deepEqual(counts, { total: 5, online: 1, attention: 2, disabled: 2 });
});

test('the online summary keeps disabled hosts out of the denominator', () => {
  const counts = environmentCounts([
    host('a', 'online'),
    host('b', 'online'),
    host('c', 'offline'),
    host('d', 'online', { enabled: false }),
  ]);
  assert.equal(environmentSummaryLabel(counts), '2/3 online · 1 need attention · 1 disabled');
});

test('the online summary does not claim a ratio when every host is disabled', () => {
  const counts = environmentCounts([
    host('a', 'disabled'),
    host('b', 'online', { enabled: false }),
  ]);
  assert.equal(environmentSummaryLabel(counts), '2 disabled');
  assert.equal(environmentSummaryLabel(environmentCounts([])), '0');
  assert.equal(
    environmentSummaryLabel(environmentCounts([host('a', 'online')])),
    '1/1 online',
  );
});

test('resource metrics stay absent when the sample is missing or nullable', () => {
  assert.deepEqual(resourceMetrics(null), []);
  const metrics = resourceMetrics(
    telemetry({ cpuPercent: null, memory: null }),
  );
  assert.deepEqual(metrics.map((metric) => metric.key), ['disk']);
  assert.equal(metrics[0]?.percent, 60);
  assert.match(metrics[0]?.detail ?? '', /GB/);
});

test('resource percentages are clamped to a sane range', () => {
  const metrics = resourceMetrics(
    telemetry({ cpuPercent: 140, memory: { usedBytes: 1, totalBytes: 2, percent: -5 } }),
  );
  assert.equal(metrics.find((metric) => metric.key === 'cpu')?.percent, 100);
  assert.equal(metrics.find((metric) => metric.key === 'memory')?.percent, 0);
});

test('probe summaries distinguish reachable, disabled and failure kinds', () => {
  assert.equal(probeSummary(null), null);
  assert.deepEqual(probeSummary({ ok: true, detail: 'codex 0.1' }), {
    tone: 'ok',
    label: 'Reachable',
    detail: 'codex 0.1',
  });
  assert.equal(
    probeSummary({ ok: false, detail: 'disabled', disabled: true })?.tone,
    'warn',
  );
  const auth = probeSummary({
    ok: false,
    detail: 'ssh authentication failed',
    kind: 'auth-required',
  });
  assert.equal(auth?.tone, 'bad');
  assert.equal(auth?.label, 'Login required');

  const hostKey = probeSummary({
    ok: false,
    detail: 'SSH host key verification failed',
    kind: 'host-key',
  });
  assert.equal(hostKey?.tone, 'bad');
  assert.equal(hostKey?.label, 'Host key verification failed');
});

test('host trouble ignores disabled hosts and truncates long errors', () => {
  assert.equal(hostTrouble(host('a', 'offline', { enabled: false })), null);
  assert.equal(hostTrouble(host('b', 'online')), null);
  assert.deepEqual(hostTrouble(host('c', 'offline', { errorKind: 'unreachable' })), {
    label: 'unreachable',
    detail: '',
  });
  assert.deepEqual(hostTrouble(host('e', 'auth-required', { errorKind: 'host-key' })), {
    label: 'Host key verification failed',
    detail: '',
  });
  const long = hostTrouble(host('d', 'offline', { error: 'x'.repeat(400) }));
  assert.equal(long?.detail.length, 160);
  assert.match(long?.detail ?? '', /\.\.\.$/);
});

test('telemetry targets skip disabled and known-unreachable hosts', () => {
  assert.deepEqual(
    telemetryTargets([
      host('online', 'online'),
      host('unknown', 'unknown'),
      host('offline', 'offline'),
      host('auth', 'auth-required'),
      host('disabled', 'disabled'),
      host('flag-off', 'online', { enabled: false }),
    ]),
    ['online', 'unknown'],
  );
});

test('batchItems keeps bounded groups without dropping items', () => {
  assert.deepEqual(batchItems([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(batchItems(['a'], 0), [['a']]);
  assert.deepEqual(batchItems([], 3), []);
});

test('a fresh sample stops being fresh once its cache window elapsed', () => {
  const now = 1_700_000_100_000;
  assert.equal(
    effectiveTelemetryStatus({ status: 'fresh', expiresAt: now + 5_000 }, now),
    'fresh',
  );
  assert.equal(
    effectiveTelemetryStatus({ status: 'fresh', expiresAt: now - 1 }, now),
    'stale',
  );
  assert.equal(
    effectiveTelemetryStatus({ status: 'fresh', expiresAt: null }, now),
    'fresh',
  );
  assert.equal(
    effectiveTelemetryStatus({ status: 'offline', expiresAt: now - 1 }, now),
    'offline',
  );
  assert.equal(effectiveTelemetryStatus(null, now), null);
  assert.equal(effectiveTelemetryStatus(undefined, now), null);
});
