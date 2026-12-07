import assert from 'node:assert/strict';
import test from 'node:test';
import React, { createElement } from 'react';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');
import { renderToStaticMarkup } from 'react-dom/server';

import { RecentSessions } from '../src/components/RecentSessions';
import {
  mergePartialSessionIndex,
  summarizeSessionIndexWarnings,
  type SessionIndexWarning,
} from '../src/lib/sessionIndexWarnings';

const hosts = [
  { id: 'host-1', name: 'Build box' },
  { id: 'host-2', name: 'Lab' },
];

test('no warnings keeps the rail quiet', () => {
  assert.equal(summarizeSessionIndexWarnings([], hosts), null);
});

test('repeated host/provider reports collapse into one notice', () => {
  const warnings: SessionIndexWarning[] = [
    { hostId: 'host-1', provider: 'codex', message: 'thread/list timed out' },
    { hostId: 'host-1', provider: 'codex', message: 'thread/list timed out' },
  ];
  const summary = summarizeSessionIndexWarnings(warnings, hosts);
  assert.ok(summary);
  assert.equal(summary.summary, 'Some sessions could not be loaded from Build box.');
  assert.deepEqual(summary.hosts, ['Build box']);
  assert.equal(summary.detail, 'Build box (Codex): thread/list timed out');
});

test('each provider on the same host stays visible', () => {
  const summary = summarizeSessionIndexWarnings(
    [
      { hostId: 'host-1', provider: 'codex', message: 'timed out' },
      { hostId: 'host-1', provider: 'agy', message: 'unreachable' },
    ],
    hosts,
  );
  assert.ok(summary);
  assert.deepEqual(summary.hosts, ['Build box']);
  assert.equal(summary.detail, 'Build box (Codex): timed out\nBuild box (AGY): unreachable');
});

test('unknown hosts fall back to a bounded id and long messages truncate', () => {
  const summary = summarizeSessionIndexWarnings(
    [
      {
        hostId: 'abcdef0123456789',
        provider: 'claude-code',
        message: 'x'.repeat(400),
      },
    ],
    hosts,
  );
  assert.ok(summary);
  assert.equal(summary.summary, 'Some sessions could not be loaded from host abcdef01.');
  assert.ok(summary.detail.startsWith('host abcdef01 (Claude Code): xxx'));
  assert.ok(summary.detail.endsWith('...'));
  assert.ok(summary.detail.length < 200);
});

test('more than three hosts summarize the tail', () => {
  const many = [
    { id: 'a', name: 'Alpha' },
    { id: 'b', name: 'Beta' },
    { id: 'c', name: 'Gamma' },
    { id: 'd', name: 'Delta' },
  ];
  const summary = summarizeSessionIndexWarnings(
    many.map((host) => ({ hostId: host.id, provider: 'codex', message: 'offline' })),
    many,
  );
  assert.ok(summary);
  assert.equal(
    summary.summary,
    'Some sessions could not be loaded from Alpha, Beta, Gamma and 1 more.',
  );
});

test('a timed-out host keeps previously known rows for the failed provider', () => {
  const previous = new Map([
    [
      'host-1',
      [
        { id: 'thread-1', provider: 'codex' as const },
        { id: 'agy:thread-1', provider: 'agy' as const },
      ],
    ],
  ]);
  const next = new Map([['host-1', []]]);
  const merged = mergePartialSessionIndex(
    previous,
    next,
    [{ hostId: 'host-1', provider: 'codex', message: 'timed out' }],
    true,
  );
  assert.deepEqual(merged.get('host-1')?.map((row) => row.id), ['thread-1']);
});

test('a filter change replaces rows even when a host warns', () => {
  const previous = new Map([
    ['host-1', [{ id: 'thread-1', provider: 'codex' as const }]],
  ]);
  const merged = mergePartialSessionIndex(
    previous,
    new Map([['host-1', []]]),
    [{ hostId: 'host-1', provider: 'codex', message: 'timed out' }],
    false,
  );
  assert.deepEqual(merged.get('host-1'), []);
});

test('new rows overlay retained rows without duplicating identity', () => {
  const previous = new Map([
    [
      'host-1',
      [
        { id: 'thread-1', provider: 'codex' as const },
        { id: 'thread-2', provider: 'codex' as const },
      ],
    ],
  ]);
  const next = new Map([['host-1', [{ id: 'thread-2', provider: 'codex' as const }]]]);
  const merged = mergePartialSessionIndex(
    previous,
    next,
    [{ hostId: 'host-1', provider: 'codex', message: 'partial' }],
    true,
  );
  assert.deepEqual(merged.get('host-1')?.map((row) => row.id), ['thread-2', 'thread-1']);
});

test('retained running rows downgrade to unknown while other stale states stay', () => {
  const previous = new Map([
    [
      'host-1',
      [
        { id: 'thread-1', provider: 'codex' as const, status: 'running' },
        { id: 'thread-2', provider: 'codex' as const, status: 'waiting' },
      ],
    ],
  ]);
  const merged = mergePartialSessionIndex(
    previous,
    new Map([['host-1', []]]),
    [{ hostId: 'host-1', provider: 'codex', message: 'timed out' }],
    true,
  );
  assert.deepEqual(
    merged.get('host-1')?.map((row) => ({ id: row.id, status: row.status })),
    [
      { id: 'thread-1', status: 'unknown' },
      { id: 'thread-2', status: 'waiting' },
    ],
  );
});

test('fresh rows keep their own status over a retained running row', () => {
  const previous = new Map([
    ['host-1', [{ id: 'thread-2', provider: 'codex' as const, status: 'running' }]],
  ]);
  const merged = mergePartialSessionIndex(
    previous,
    new Map([['host-1', [{ id: 'thread-2', provider: 'codex' as const, status: 'idle' }]]]),
    [{ hostId: 'host-1', provider: 'codex', message: 'partial' }],
    true,
  );
  assert.deepEqual(
    merged.get('host-1')?.map((row) => ({ id: row.id, status: row.status })),
    [{ id: 'thread-2', status: 'idle' }],
  );
});

test('recent sessions renders the partial-index retry notice', () => {
  // The node tsx loader uses the classic JSX runtime for .tsx imports.
  Object.assign(globalThis, { React });
  const html = renderToStaticMarkup(
    createElement(RecentSessions, {
      hosts: [
        {
          id: 'host-1',
          name: 'Build box',
          kind: 'local',
          status: 'online',
          lastSeenAt: null,
          error: null,
          serverVersion: null,
        },
      ],
      sessionsByHost: new Map(),
      loading: false,
      archived: false,
      warning: {
        hosts: ['Build box'],
        summary: 'Some sessions could not be loaded from Build box.',
        detail: 'Build box (Codex): timed out',
      },
      onRetry: () => undefined,
      onSelect: () => undefined,
      onNew: () => undefined,
    }),
  );
  assert.match(html, /Some sessions could not be loaded from Build box\./);
  assert.match(html, />Retry</);
  assert.match(html, /title="Build box \(Codex\): timed out"/);
});

test('Issue #165/#12 suppresses noisy retry banner for SSH hosts reachable in degraded cli-missing state', () => {
  const sshHosts = [
    {
      id: 'host-tencent',
      name: 'tencent',
      status: 'degraded',
      errorKind: 'cli-missing',
      cliStatus: 'missing',
      hostReachable: true,
    },
    {
      id: 'host-broken',
      name: 'prod-box',
      status: 'offline',
      errorKind: 'unreachable',
      hostReachable: false,
    },
  ];

  // Reached SSH host with missing codex CLI stays quiet in the rail.
  assert.equal(
    summarizeSessionIndexWarnings(
      [
        {
          hostId: 'host-tencent',
          provider: 'codex',
          message: 'Host is disconnected. Its sessions could not be refreshed.',
        },
      ],
      sshHosts,
    ),
    null,
  );

  // Explicit cli-missing warning kind/message is also suppressed.
  assert.equal(
    summarizeSessionIndexWarnings(
      [
        {
          hostId: 'host-1',
          provider: 'codex',
          kind: 'cli-missing',
          message: 'codex CLI was not found on the host',
        },
      ],
      hosts,
    ),
    null,
  );

  // Genuine network disconnect or timeout still surfaces the retry notice.
  const realError = summarizeSessionIndexWarnings(
    [
      {
        hostId: 'host-tencent',
        provider: 'codex',
        message: 'Host is disconnected. Its sessions could not be refreshed.',
      },
      {
        hostId: 'host-broken',
        provider: 'codex',
        message: 'Session discovery timed out. Try again or filter by host/provider.',
      },
    ],
    sshHosts,
  );
  assert.ok(realError);
  assert.deepEqual(realError.hosts, ['prod-box']);
  assert.equal(realError.summary, 'Some sessions could not be loaded from prod-box.');

  // Even on a degraded host, an explicit timeout or auth error still surfaces.
  const degradedTimeout = summarizeSessionIndexWarnings(
    [
      {
        hostId: 'host-tencent',
        provider: 'codex',
        message: 'Session discovery timed out. Try again or filter by host/provider.',
      },
    ],
    sshHosts,
  );
  assert.ok(degradedTimeout);
  assert.deepEqual(degradedTimeout.hosts, ['tencent']);
});
