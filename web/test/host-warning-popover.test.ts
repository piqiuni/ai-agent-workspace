import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

Object.assign(globalThis, { React });

import { setLocale, tNow } from '../src/i18n/store';
import type { Host, SessionSummary } from '../src/lib/api';
import {
  aggregateSessionIndexWarningsByHost,
  resolveSessionIndexHostWarnings,
  summarizeSessionIndexWarnings,
  type SessionIndexHostWarning,
  type SessionIndexWarning,
} from '../src/lib/sessionIndexWarnings';
import {
  clampHostWarningPopoverPosition,
  HostWarningPopover,
} from '../src/components/rail/HostWarningPopover';
import { Rail, type RailProps } from '../src/components/Rail';
import { WorkspaceOnlyRail } from '../src/views/workspace/WorkspaceOnlyRail';

const makeHost = (id: string, name: string, overrides: Partial<Host> = {}): Host => ({
  id,
  name,
  kind: id === 'win' ? 'local' : 'ssh',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: '0.175.0',
  ...overrides,
});

const hosts: Host[] = [
  makeHost('win', 'win'),
  makeHost('tencent', 'tencent'),
  makeHost('healthy', 'healthy-box'),
];

const noop = () => {};

function baseRailProps(overrides: Partial<RailProps> = {}): RailProps {
  return {
    user: { id: 'u-1', username: 'dev', role: 'admin' },
    hosts,
    sessionsByHost: new Map<string, SessionSummary[]>([
      ['win', []],
      ['tencent', []],
      ['healthy', []],
    ]),
    loadingSessions: false,
    projectsByHost: new Map(),
    logicalProjects: [],
    workspaces: [],
    archivedView: false,
    hostFilter: 'all',
    providerFilter: 'all',
    statusFilter: 'all',
    projectFilter: 'all',
    search: '',
    selectedSessionId: null,
    selectedHostId: null,
    selectedWorkspaceKey: null,
    unread: new Set(),
    runningStarts: new Map(),
    indexWarning: null,
    onSearch: noop,
    onRetrySessions: noop,
    onArchivedView: noop,
    onHostFilter: noop,
    onProviderFilter: noop,
    onStatusFilter: noop,
    onProjectFilter: noop,
    onSelectSession: noop,
    onToggleArchive: noop,
    onNewSession: noop,
    onOpenWorkspace: noop,
    onAddHost: noop,
    onEditHost: noop,
    onOpenSettings: noop,
    ...overrides,
  };
}

test('aggregateSessionIndexWarningsByHost produces structured per-Host records and suppresses benign cli-missing', () => {
  setLocale('en-US');
  const warnings: SessionIndexWarning[] = [
    { hostId: 'tencent', provider: 'codex', message: 'Session discovery timed out' },
    { hostId: 'tencent', provider: 'codex', message: 'Session discovery timed out' },
    { hostId: 'tencent', provider: 'agy', message: 'Session discovery timed out' },
    { hostId: 'win', provider: 'claude-code', message: 'host key verification failed' },
    { hostId: 'healthy', provider: 'codex', kind: 'cli-missing', message: 'codex CLI was not found on the host' },
    { hostId: 'healthy', provider: 'agy', kind: 'not-configured', message: 'provider CLI is not configured for this Host' },
  ];

  const byHost = aggregateSessionIndexWarningsByHost(warnings, hosts, tNow);
  assert.deepEqual(byHost, [
    {
      hostId: 'tencent',
      hostName: 'tencent',
      failedProviders: ['codex', 'agy'],
      reason: 'Session discovery timed out',
      retryable: true,
    },
    {
      hostId: 'win',
      hostName: 'win',
      failedProviders: ['claude-code'],
      reason: 'SSH host key verification failed (verify known_hosts)',
      retryable: false,
    },
  ]);

  // If a host has both a non-retryable and retryable provider failure, host stays retryable.
  const mixed = aggregateSessionIndexWarningsByHost(
    [
      { hostId: 'win', provider: 'claude-code', message: 'host key verification failed' },
      { hostId: 'win', provider: 'codex', message: 'connection closed before the request completed' },
    ],
    hosts,
    tNow,
  );
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0]!.retryable, true);
  assert.deepEqual(mixed[0]!.failedProviders, ['claude-code', 'codex']);

  // summarizeSessionIndexWarnings attaches byHost while keeping legacy fields intact.
  const summary = summarizeSessionIndexWarnings(warnings, hosts, tNow);
  assert.ok(summary);
  assert.deepEqual(summary.hosts, ['tencent', 'win']);
  assert.deepEqual(summary.byHost, byHost);

  // zh-CN localization works for structured per-Host records too.
  setLocale('zh-CN');
  const zhByHost = aggregateSessionIndexWarningsByHost(
    [{ hostId: 'tencent', provider: 'codex', message: 'host could not be reached' }],
    hosts,
    tNow,
  );
  assert.match(zhByHost[0]!.reason, /无法连接到主机/);

  // Legacy or top-level summary without byHost becomes a fallback aggregated record.
  const fallback = resolveSessionIndexHostWarnings({
    hosts: [],
    summary: 'Sessions could not be refreshed.',
    detail: 'Gateway returned 502',
  });
  assert.deepEqual(fallback, [
    {
      hostId: '',
      hostName: 'Sessions could not be refreshed.',
      failedProviders: [],
      reason: 'Gateway returned 502',
      retryable: true,
    },
  ]);
});

test('clampHostWarningPopoverPosition keeps popovers within viewport bounds', () => {
  // Right placement flips left when anchor is near the right edge.
  const flippedLeft = clampHostWarningPopoverPosition({
    anchorRect: { left: 920, right: 940, top: 100, bottom: 120 },
    popoverWidth: 280,
    popoverHeight: 140,
    viewportWidth: 1000,
    viewportHeight: 700,
    placement: 'right',
  });
  assert.equal(flippedLeft.left, 920 - 280 - 8);
  assert.equal(flippedLeft.top, 100);

  // Top placement places above footer trigger and clamps left/top inside margin.
  const aboveFooter = clampHostWarningPopoverPosition({
    anchorRect: { left: 120, right: 144, top: 660, bottom: 682 },
    popoverWidth: 320,
    popoverHeight: 200,
    viewportWidth: 1000,
    viewportHeight: 700,
    placement: 'top',
  });
  assert.equal(aboveFooter.left, 120);
  assert.equal(aboveFooter.top, 660 - 200 - 8);

  // Top placement flips below when near top edge.
  const flippedDown = clampHostWarningPopoverPosition({
    anchorRect: { left: 2, right: 24, top: 10, bottom: 32 },
    popoverWidth: 320,
    popoverHeight: 200,
    viewportWidth: 360,
    viewportHeight: 700,
    placement: 'top',
  });
  assert.equal(flippedDown.left, 8);
  assert.equal(flippedDown.top, 40);
});

test('HostWarningPopover renders single-host and aggregated modes cleanly in SSR', () => {
  setLocale('en-US');
  const empty = renderToStaticMarkup(createElement(HostWarningPopover, { warnings: [] }));
  assert.equal(empty, '');

  const tencentWarning: SessionIndexHostWarning = {
    hostId: 'tencent',
    hostName: 'tencent',
    failedProviders: ['codex', 'agy'],
    reason: 'Session discovery timed out',
    retryable: true,
  };
  const winWarning: SessionIndexHostWarning = {
    hostId: 'win',
    hostName: 'win',
    failedProviders: ['claude-code'],
    reason: 'SSH host key verification failed.',
    retryable: false,
  };

  const singleHtml = renderToStaticMarkup(
    createElement(HostWarningPopover, {
      warning: tencentWarning,
      defaultOpen: true,
      portal: false,
      onRetryHost: noop,
    }),
  );
  assert.match(singleHtml, /data-host-warning-trigger="tencent"/);
  assert.match(singleHtml, /aria-label="Session load warning on tencent"/);
  assert.match(singleHtml, /aria-expanded="true"/);
  assert.match(singleHtml, /data-host-warning-popover="single"/);
  assert.match(singleHtml, /Partial load on tencent/);
  assert.match(singleHtml, />Codex</);
  assert.match(singleHtml, />AGY</);
  assert.match(singleHtml, /Session discovery timed out/);
  assert.match(singleHtml, /data-host-warning-retry="tencent"/);
  assert.match(singleHtml, />Retry</);

  const nonRetryableHtml = renderToStaticMarkup(
    createElement(HostWarningPopover, {
      warning: winWarning,
      defaultOpen: true,
      portal: false,
      onRetryHost: noop,
    }),
  );
  assert.doesNotMatch(nonRetryableHtml, /data-host-warning-retry="win"/);
  assert.match(nonRetryableHtml, /Check Host configuration before retrying\./);

  const aggregatedHtml = renderToStaticMarkup(
    createElement(HostWarningPopover, {
      mode: 'aggregated',
      warnings: [tencentWarning, winWarning],
      defaultOpen: true,
      portal: false,
      onRetryHost: noop,
      onRetryAll: noop,
    }),
  );
  assert.match(aggregatedHtml, /data-host-warning-trigger="all"/);
  assert.match(aggregatedHtml, /aria-label="2 host session load warnings"/);
  assert.match(aggregatedHtml, /host-warning-trigger__count[^>]*>2</);
  assert.match(aggregatedHtml, /data-host-warning-popover="aggregated"/);
  assert.match(aggregatedHtml, /Session load issues \(2\)/);
  assert.match(aggregatedHtml, /data-host-warning-item="tencent"/);
  assert.match(aggregatedHtml, /data-host-warning-item="win"/);
  assert.match(aggregatedHtml, /data-host-warning-retry="tencent"/);
  assert.doesNotMatch(aggregatedHtml, /data-host-warning-retry="win"/);
  assert.match(aggregatedHtml, /data-host-warning-retry-all="true"/);
  assert.match(aggregatedHtml, />Retry all</);
});

test('Rail and WorkspaceOnlyRail remove the raw bottom warning banner and mount per-Host + footer indicators', () => {
  setLocale('zh-CN');
  const indexWarning = summarizeSessionIndexWarnings(
    [
      { hostId: 'tencent', provider: 'codex', message: 'host could not be reached' },
      { hostId: 'win', provider: 'agy', message: 'Session discovery timed out' },
    ],
    hosts,
    tNow,
  );
  assert.ok(indexWarning);

  const railHtml = renderToStaticMarkup(createElement(Rail, baseRailProps({ indexWarning })));
  assert.doesNotMatch(railHtml, /无法从 tencent, win 加载部分会话/);
  assert.doesNotMatch(railHtml, /class="rail-loading"/);
  assert.match(railHtml, /data-host-warning-trigger="tencent"/);
  assert.match(railHtml, /data-host-warning-trigger="win"/);
  assert.doesNotMatch(railHtml, /data-host-warning-trigger="healthy"/);
  assert.match(railHtml, /data-host-warning-trigger="all"/);

  const wsRailHtml = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts,
      sessionsByHost: new Map([
        ['win', [{ id: 's1', hostId: 'win', title: 'S1', cwd: '/proj/a', status: 'idle', updatedAt: 1 } as SessionSummary]],
        ['tencent', []],
        ['healthy', []],
      ]),
      projectsByHost: new Map(),
      logicalProjects: [],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: null,
      unread: new Set(),
      indexWarning,
      onHostFilter: noop,
      onRetrySessions: noop,
      onSelectWorkspace: noop,
      onNewSessionForWorkspace: noop,
      onImportProjects: noop,
      onAddHost: noop,
      onOpenSettings: noop,
    }),
  );
  assert.doesNotMatch(wsRailHtml, /无法从 tencent, win 加载部分会话/);
  assert.doesNotMatch(wsRailHtml, /class="rail-loading"/);
  assert.match(wsRailHtml, /data-host-warning-trigger="tencent"/);
  assert.match(wsRailHtml, /data-host-warning-trigger="win"/);
  assert.doesNotMatch(wsRailHtml, /data-host-warning-trigger="healthy"/);
  assert.match(wsRailHtml, /data-host-warning-trigger="all"/);

  // Issue #661 wires sidebarGrouping into Rail: in by-project mode, warnings aggregate on the footer trigger.
  const railByProjectHtml = renderToStaticMarkup(
    createElement(Rail, baseRailProps({ indexWarning, sidebarGrouping: 'by-project' })),
  );
  assert.doesNotMatch(railByProjectHtml, /无法从 tencent, win 加载部分会话/);
  assert.doesNotMatch(railByProjectHtml, /class="rail-loading"/);
  assert.match(railByProjectHtml, /data-sidebar-grouping="by-project"/);
  assert.doesNotMatch(railByProjectHtml, /data-host-warning-trigger="tencent"/);
  assert.doesNotMatch(railByProjectHtml, /data-host-warning-trigger="win"/);
  assert.match(railByProjectHtml, /data-host-warning-trigger="all"/);

  const wsByProjectHtml = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts,
      sessionsByHost: new Map([
        ['win', [{ id: 's1', hostId: 'win', title: 'S1', cwd: '/proj/a', status: 'idle', updatedAt: 1 } as SessionSummary]],
        ['tencent', []],
        ['healthy', []],
      ]),
      projectsByHost: new Map(),
      logicalProjects: [],
      loadingSessions: false,
      hostFilter: 'all',
      sidebarGrouping: 'by-project',
      selectedWorkspaceKey: null,
      unread: new Set(),
      indexWarning,
      onHostFilter: noop,
      onRetrySessions: noop,
      onSelectWorkspace: noop,
      onNewSessionForWorkspace: noop,
      onImportProjects: noop,
      onAddHost: noop,
      onOpenSettings: noop,
    }),
  );
  assert.doesNotMatch(wsByProjectHtml, /无法从 tencent, win 加载部分会话/);
  assert.doesNotMatch(wsByProjectHtml, /class="rail-loading"/);
  assert.doesNotMatch(wsByProjectHtml, /data-host-warning-trigger="tencent"/);
  assert.doesNotMatch(wsByProjectHtml, /data-host-warning-trigger="win"/);
  assert.match(wsByProjectHtml, /data-host-warning-trigger="all"/);

  // Loading state suppresses indicators, and null warning stays completely quiet.
  const loadingHtml = renderToStaticMarkup(
    createElement(Rail, baseRailProps({ indexWarning, loadingSessions: true })),
  );
  assert.doesNotMatch(loadingHtml, /data-host-warning-trigger=/);

  const quietHtml = renderToStaticMarkup(createElement(Rail, baseRailProps({ indexWarning: null })));
  assert.doesNotMatch(quietHtml, /data-host-warning-trigger=/);

  // Global sessionsLoadError without byHost mounts only on footer, not on individual host rows.
  const globalErrHtml = renderToStaticMarkup(
    createElement(
      Rail,
      baseRailProps({
        indexWarning: { hosts: [], summary: '无法刷新会话。', detail: 'HTTP 502' },
      }),
    ),
  );
  assert.doesNotMatch(globalErrHtml, /class="rail-loading"/);
  assert.doesNotMatch(globalErrHtml, /data-host-warning-trigger="tencent"/);
  assert.doesNotMatch(globalErrHtml, /data-host-warning-trigger="win"/);
  assert.match(globalErrHtml, /data-host-warning-trigger="all"/);
});

test('84-host-warning-popover.css uses semantic theme variables only', () => {
  const cssPath = path.resolve('web/src/styles/components/84-host-warning-popover.css');
  const raw = fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(raw, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals');
  assert.doesNotMatch(raw, /\b(?:rgb|rgba|hsl|hsla)\s*\(/i, 'no rgb/hsl literals');
  assert.doesNotMatch(raw, /backdrop-filter\s*:\s*blur\(/i, 'no blur');
  assert.doesNotMatch(
    raw,
    /transition\s*:[^;]*(?:background|color|border-color)/i,
    'no static color transitions',
  );
});

test('HostWarningPopover handles click, hover, Esc, click-outside, per-Host Retry, and Retry-all callbacks', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
      headless: true,
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for HostWarningPopover interaction test');
    return;
  }

  const entrySource = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { setLocale } from './web/src/i18n/store';
    import { HostWarningPopover } from './web/src/components/rail/HostWarningPopover';

    setLocale('en-US');
    const events = [];
    window.__events = events;

    const tencent = {
      hostId: 'tencent',
      hostName: 'tencent',
      failedProviders: ['codex'],
      reason: 'Timed out',
      retryable: true,
    };
    const win = {
      hostId: 'win',
      hostName: 'win',
      failedProviders: ['agy'],
      reason: 'Disconnected',
      retryable: true,
    };

    createRoot(document.getElementById('root')).render(
      React.createElement('div', { style: { display: 'flex', gap: '40px', padding: '120px 20px' } },
        React.createElement(HostWarningPopover, {
          warning: tencent,
          placement: 'right',
          onRetryHost: (hostId) => events.push('retry:' + hostId),
          onRetryAll: () => events.push('retry:all'),
        }),
        React.createElement(HostWarningPopover, {
          mode: 'aggregated',
          warnings: [tencent, win],
          placement: 'top',
          onRetryHost: (hostId) => events.push('agg-retry:' + hostId),
          onRetryAll: () => events.push('agg-retry:all'),
        }),
        React.createElement('button', { id: 'outside', type: 'button' }, 'Outside'),
      ),
    );
  `;

  try {
    const bundle = await build({
      stdin: {
        contents: entrySource,
        resolveDir: process.cwd(),
        loader: 'tsx',
        sourcefile: 'host-warning-fixture.tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css =
      fs.readFileSync(path.resolve('web/src/styles/theme.css'), 'utf8') +
      '\n' +
      fs.readFileSync(path.resolve('web/src/styles/components/84-host-warning-popover.css'), 'utf8');
    const js = bundle.outputFiles[0]!.text;

    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: js });

    // Single-host hover opens popover, click pins it, Retry fires per-Host callback.
    const singleTrigger = page.getByTestId('host-warning-trigger-tencent');
    await singleTrigger.hover();
    await page.locator('[data-host-warning-popover="single"]').waitFor({ state: 'visible' });
    await singleTrigger.click();
    await page.locator('[data-host-warning-retry="tencent"]').click();
    await page.locator('[data-host-warning-popover="single"]').waitFor({ state: 'hidden' });

    // Escape closes pinned popover.
    await singleTrigger.click();
    await page.locator('[data-host-warning-popover="single"]').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await page.locator('[data-host-warning-popover="single"]').waitFor({ state: 'hidden' });

    // Click outside closes aggregated popover.
    const aggTrigger = page.getByTestId('host-warning-trigger-aggregated');
    await aggTrigger.click();
    await page.locator('[data-host-warning-popover="aggregated"]').waitFor({ state: 'visible' });
    await page.locator('#outside').click();
    await page.locator('[data-host-warning-popover="aggregated"]').waitFor({ state: 'hidden' });

    // Aggregated mode: per-Host Retry and Retry-all callbacks fire cleanly.
    await aggTrigger.click();
    await page.locator('[data-host-warning-retry="win"]').click();
    await page.locator('[data-host-warning-popover="aggregated"]').waitFor({ state: 'hidden' });

    await aggTrigger.click();
    await page.locator('[data-host-warning-retry-all="true"]').click();
    await page.locator('[data-host-warning-popover="aggregated"]').waitFor({ state: 'hidden' });

    const events = await page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    assert.deepEqual(events, ['retry:tencent', 'agg-retry:win', 'agg-retry:all']);
    await page.close();
  } finally {
    await browser.close();
  }
});
