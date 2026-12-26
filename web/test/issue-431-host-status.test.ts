import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium, type Page, type Route } from 'playwright-core';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';
import { setLocale } from '../src/i18n/store';
import {
  HostResourceCard,
  type HostResourceCardProps,
} from '../src/views/nodes/HostResourceCard';
import {
  failJob,
  finishJob,
  idleJob,
  mergeHostProviderAuthMatrix,
  mergeProviderProbe,
  providerProbeJobPhase,
  skipJob,
  startJob,
} from '../src/lib/hostStatusJobs';
import type {
  Host,
  HostProviderAuthGroup,
  HostTelemetry,
  ProviderId,
  ProviderProbe,
} from '../src/lib/api';
import { TELEMETRY_DEFAULT_METRICS } from '../src/lib/telemetryPrefs';
import { authMatrix, failureAuthMatrix } from './fixtures/host-status-auth.js';

Object.assign(globalThis, { React });

const now = Date.now();
const winHost: Host = {
  id: 'win',
  name: 'win',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: now,
  error: null,
  serverVersion: '0.1.73',
};
const remoteHost: Host = {
  id: 'remote',
  name: 'remote',
  kind: 'ssh',
  sshTarget: 'ubuntu@build.example.invalid',
  enabled: true,
  status: 'online',
  hostReachable: true,
  lastSeenAt: now,
  error: null,
  serverVersion: '0.1.73',
};

function telemetryFor(hostId: 'win' | 'remote'): HostTelemetry {
  if (hostId === 'win') {
    return {
      status: 'fresh',
      sampledAt: now,
      expiresAt: now + 60_000,
      cpuPercent: 31,
      load1: null,
      cpuCount: 16,
      cpuModel: 'Intel(R) Core(TM) Ultra 9 285H',
      memory: {
        usedBytes: 21.6 * 1024 ** 3,
        totalBytes: 31.5 * 1024 ** 3,
        percent: 69,
      },
      disk: {
        mount: 'C:\\',
        usedBytes: 834 * 1024 ** 3,
        totalBytes: 953 * 1024 ** 3,
        percent: 88,
      },
      gpu: null,
      gpus: [],
      network: null,
      swap: null,
      uptimeSec: 95_000,
      error: null,
    };
  }
  return {
    status: 'fresh',
    sampledAt: now,
    expiresAt: now + 60_000,
    cpuPercent: 8,
    load1: 0.34,
    cpuCount: 4,
    cpuModel: 'Intel(R) Xeon(R) Gold 6148 CPU @ 2.40GHz',
    memory: { usedBytes: 1.7 * 1024 ** 3, totalBytes: 3.5 * 1024 ** 3, percent: 48 },
    disk: { mount: '/', usedBytes: 43 * 1024 ** 3, totalBytes: 63 * 1024 ** 3, percent: 69 },
    gpu: {
      status: 'none',
      name: null,
      percent: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      source: 'unavailable',
    },
    gpus: [],
    network: {
      interfaceName: 'eth0',
      linkSpeedMbps: 1000,
      rxBytesPerSec: 128_000,
      txBytesPerSec: 64_000,
    },
    swap: null,
    uptimeSec: 200_000,
    error: null,
  };
}

function providerProbe(provider: ProviderId, hostId: string, at = Date.now()): ProviderProbe & { hostId: string } {
  return {
    hostId,
    provider,
    availability: 'available',
    version: provider === 'codex' ? '0.172.0' : provider === 'agy' ? '1.6.0' : '2.1.138',
    loginStatus: 'authenticated',
    probedAt: at,
    expiresAt: at + 600_000,
    error: null,
    errorKind: null,
  };
}

const pairingDescriptor = {
  revision: 'device-pairing-v1',
  readOnly: true,
  state: 'blocked',
  autoAuthorize: false,
  authorization: {
    status: 'not_granted',
    requiresHumanConfirmation: true,
    grantsSession: false,
    grantsHostAccess: false,
  },
  sessionBoundary: {
    currentUserRequired: true,
    sessionCookie: 'ch_session',
    createsSession: false,
    modifiesCookie: false,
  },
  exposure: { publicBindCreated: false, entrypoint: 'none', relay: 'not_configured' },
  pending: null,
  blocked: { reason: 'no_pending_pairing_intent', detail: 'Create a pairing intent first.' },
  warnings: [],
};

async function fulfillBaseApi(route: Route, pathname: string): Promise<boolean> {
  if (pathname === '/api/profiles') {
    await route.fulfill({ json: { profiles: [] } });
    return true;
  }
  if (pathname === '/api/secret-bundles') {
    await route.fulfill({ json: { bundles: [] } });
    return true;
  }
  if (pathname === '/api/auth/devices') {
    await route.fulfill({ json: { devices: [], audit: [], auditLimit: 24 } });
    return true;
  }
  if (pathname === '/api/auth/device-pairing') {
    await route.fulfill({ json: pairingDescriptor });
    return true;
  }
  if (pathname === '/api/auth/device-pairing/requests') {
    await route.fulfill({ json: { requests: [] } });
    return true;
  }
  return false;
}

async function fulfillSafe(route: Route, options: Parameters<Route['fulfill']>[0]): Promise<void> {
  try {
    fs.mkdirSync('artifacts/issue-431-host-status', { recursive: true });
    await route.fulfill(options);
  } catch {
    /* request was aborted or the page closed */
  }
}

test('#431 HostResourceCard renders independent telemetry, probe, and per-Provider CLI states', () => {
  setLocale('zh-CN');
  const group: HostProviderAuthGroup = {
    hostId: winHost.id,
    name: winHost.name,
    kind: winHost.kind,
    providers: [
      {
        provider: 'codex',
        availability: 'available',
        version: '0.172.0',
        loginStatus: 'authenticated',
        cachedAt: now - 20_000,
        expiresAt: now + 600_000,
        stale: false,
        errorKind: null,
      },
      {
        provider: 'claude-code',
        availability: 'missing',
        version: null,
        loginStatus: null,
        cachedAt: now - 20_000,
        expiresAt: now + 600_000,
        stale: false,
        errorKind: 'cli-missing',
      },
      {
        provider: 'agy',
        availability: 'unsupported',
        version: null,
        loginStatus: null,
        cachedAt: now - 20_000,
        expiresAt: now + 600_000,
        stale: false,
        errorKind: 'not-configured',
      },
    ],
  };
  const props: HostResourceCardProps = {
    host: winHost,
    sample: telemetryFor('win'),
    probe: null,
    cliGroup: group,
    telemetryGraceMs: 15_000,
    paused: false,
    metrics: TELEMETRY_DEFAULT_METRICS,
    toggleBusy: false,
    telemetryState: failJob(
      startJob(idleJob(now - 60_000), now - 2_000),
      'timeout',
      '遥测请求超时',
      now,
    ),
    probeState: startJob(idleJob(now - 60_000), now - 1_000),
    cliProviderStates: {
      codex: failJob(
        startJob(idleJob(now - 20_000), now - 500),
        'timeout',
        'Codex 检测超时',
        now,
      ),
      'claude-code': startJob(idleJob(now - 20_000), now - 500),
      agy: skipJob(idleJob(now - 20_000), now),
    },
    onProbe: () => {},
    onRetryProbe: () => {},
    onSkipProbe: () => {},
    onRefreshCli: () => {},
    onRetryCliProvider: () => {},
    onSkipCliProvider: () => {},
    onRetryCliLoad: () => {},
    onToggleHost: () => {},
    onEditHost: () => {},
    onRetryTelemetry: () => {},
    onSkipTelemetry: () => {},
  };
  const html = renderToStaticMarkup(createElement(HostResourceCard, props));

  assert.match(html, /data-nodes-telemetry-state="timeout"/);
  assert.match(html, /data-nodes-retry-telemetry="win"/);
  assert.match(html, /data-nodes-skip-telemetry="win"/);
  assert.match(html, /data-nodes-probe-state="win"[^>]*data-probe-phase="loading"/);
  assert.match(html, /data-node-skip-probe="win"/);
  assert.match(html, /data-nodes-cli-row="win:codex"[^>]*data-cli-phase="timeout"/);
  assert.match(html, /data-nodes-cli-row="win:claude-code"[^>]*data-cli-phase="loading"/);
  assert.match(html, /data-nodes-cli-row="win:agy"[^>]*data-cli-phase="skipped"/);
  assert.match(html, /data-nodes-cli="win:codex"/);
  assert.doesNotMatch(html, /data-nodes-cli="win:claude-code"/);
  assert.match(html, /data-nodes-cli-unavailable="win"/);
  assert.match(html, /不可用：Claude · AGY/);
  assert.match(html, /上次成功/);

  const businessFailureHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      ...props,
      sample: { ...telemetryFor('win'), status: 'offline', error: null },
      probe: { ok: false, kind: 'unreachable', detail: 'remote unreachable' },
      telemetryState: idleJob(now - 60_000),
      probeState: idleJob(now - 60_000),
      cliProviderStates: {},
    }),
  );
  assert.match(businessFailureHtml, /data-nodes-telemetry-state="error"/);
  assert.match(businessFailureHtml, /data-nodes-retry-telemetry="win"/);
  assert.match(businessFailureHtml, /data-nodes-probe-state="win"[^>]*data-probe-phase="error"/);
  assert.match(businessFailureHtml, /data-node-retry-probe="win"/);
  assert.match(businessFailureHtml, /data-nodes-cli-row="win:claude-code"[^>]*data-cli-phase="error"/);
  assert.match(businessFailureHtml, /data-nodes-cli-row="win:agy"[^>]*data-cli-phase="error"/);
  assert.match(businessFailureHtml, /data-cli-retry="win:claude-code"/);
  assert.match(businessFailureHtml, /data-cli-retry="win:agy"/);
  const cachedFailureRow =
    businessFailureHtml.match(
      /data-nodes-cli-row="win:claude-code"[\s\S]*?data-nodes-cli-row="win:agy"/,
    )?.[0] ?? '';
  assert.doesNotMatch(cachedFailureRow, /上次成功/);

  const emptyHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      ...props,
      sample: null,
      cliGroup: null,
      telemetryState: idleJob(),
      probeState: idleJob(),
      cliProviderStates: {},
    }),
  );
  assert.match(emptyHtml, /暂无数据/);
  assert.match(emptyHtml, /等待遥测/);
  assert.doesNotMatch(emptyHtml, /未采集|— —/);

  setLocale('en-US');
  const englishHtml = renderToStaticMarkup(
    createElement(HostResourceCard, { ...props, sample: null, cliGroup: null }),
  );
  assert.match(englishHtml, /No data/);
  assert.match(englishHtml, /Waiting for telemetry/);
});

test('#431 Host job helpers keep telemetry, probe, and Provider results independent', () => {
  const initial = idleJob(5_000);
  const loading = startJob(initial, 10_000);
  assert.equal(loading.phase, 'loading');
  assert.equal(loading.lastSuccessAt, 5_000);
  const timedOut = failJob(loading, 'timeout', 'timed out', 12_000);
  assert.equal(timedOut.phase, 'timeout');
  assert.equal(timedOut.lastSuccessAt, 5_000);
  const finished = finishJob(loading, 13_000, 12_500);
  assert.equal(finished.phase, 'success');
  assert.equal(finished.lastSuccessAt, 12_500);
  assert.equal(skipJob(loading, 14_000).phase, 'skipped');

  const group = authMatrix(now).groups[0]!;
  const probe = providerProbe('agy', 'win', now + 10_000);
  const merged = mergeProviderProbe(group, winHost, probe, now + 10_000);
  assert.equal(merged.providers.find((row) => row.provider === 'agy')?.version, '1.6.0');
  assert.equal(merged.providers.find((row) => row.provider === 'codex')?.version, '0.172.0');

  const refreshed = mergeHostProviderAuthMatrix(
    { win: merged },
    {
      generatedAt: now - 1,
      groups: [
        {
          ...group,
          providers: group.providers.map((row) =>
            row.provider === 'agy'
              ? { ...row, version: '0.1.0', cachedAt: now - 2_000 }
              : row,
          ),
        },
      ],
    },
  );
  assert.equal(
    refreshed.win?.providers.find((row) => row.provider === 'agy')?.version,
    '1.6.0',
    'a slow passive matrix must not overwrite a newer local probe result',
  );
  assert.equal(providerProbeJobPhase({ ...probe, errorKind: 'timeout' }), 'timeout');
  assert.equal(providerProbeJobPhase({ ...probe, errorKind: 'unreachable' }), 'error');
  assert.equal(providerProbeJobPhase(probe), 'success');
});

test('#431 win/remote cards stay aligned and slow fixtures never block other Hosts', { timeout: 120_000 }, async (t) => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : {
            channel:
              process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
          }),
    });
  } catch (error) {
    t.skip(`Chromium/Edge is unavailable: ${String(error)}`);
    return;
  }
  const hmrProbe = await listenOnEphemeralPort(() => http.createServer());
  const hmrPort = Number(new URL(hmrProbe.url).port);
  await new Promise<void>((resolve) => hmrProbe.server.close(() => resolve()));
  const vite = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { middlewareMode: true, hmr: { port: hmrPort }, open: false },
    logLevel: 'error',
  });
  const listener = await listenOnEphemeralPort(() => http.createServer(vite.middlewares));
  const fixtureUrl = `${listener.url}/test/fixtures/nodes-host-status.html`;
  try {
    const layoutPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const layoutErrors: string[] = [];
    layoutPage.on('pageerror', (error) => layoutErrors.push(`pageerror: ${error.message}`));
    layoutPage.on('console', (message) => {
      if (message.type() === 'error') layoutErrors.push(`console: ${message.text()}`);
    });
    await layoutPage.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'zh-CN'));
    await layoutPage.route('**/api/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (!pathname.startsWith('/api/')) return route.continue();
      if (await fulfillBaseApi(route, pathname)) return;
      if (pathname === '/api/hosts/provider-auth') {
        await route.fulfill({ json: authMatrix() });
        return;
      }
      const telemetryMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/telemetry$/);
      if (telemetryMatch) {
        const id = decodeURIComponent(telemetryMatch[1]!) as 'win' | 'remote';
        await route.fulfill({ json: { telemetry: telemetryFor(id) } });
        return;
      }
      await route.fulfill({ json: {} });
    });
    await layoutPage.goto(fixtureUrl);
    await layoutPage.locator('[data-nodes-host-card="win"]').waitFor({ timeout: 5_000 }).catch(async (cause) => {
      throw new Error(
        `${String(cause)}\nlayoutErrors=${layoutErrors.join(' | ')}\nbody=${await layoutPage.locator('body').innerText()}`,
      );
    });
    await layoutPage.locator('[data-nodes-host-card="remote"]').waitFor();
    assert.doesNotMatch(await layoutPage.locator('body').innerText(), /\[dialogs?\./);
    await layoutPage.locator('[data-nodes-host-card="win"] [data-nodes-telemetry-state="success"]').waitFor();
    await layoutPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="success"]').waitFor();

    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1440, 640, 390]) {
        await layoutPage.setViewportSize({ width, height: 1000 });
        await layoutPage.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
          document.documentElement.style.colorScheme = nextTheme;
        }, theme);
        await layoutPage.waitForTimeout(20);
        const audit = await layoutPage.evaluate(() => {
          const cards = [...document.querySelectorAll<HTMLElement>('[data-nodes-host-card]')].map(
            (card) => {
              const cardRect = card.getBoundingClientRect();
              const buttons = [...card.querySelectorAll('button')].map((button) =>
                button.getBoundingClientRect(),
              );
              const metrics = [...card.querySelectorAll<HTMLElement>('.nodes-clean-metric')].map(
                (metric) => metric.getBoundingClientRect().height,
              );
              const head = card.querySelector('.nodes-host-card__head')?.getBoundingClientRect();
              const icons = card.querySelector('.nodes-clean-head__icons')?.getBoundingClientRect();
              const overlaps =
                Boolean(head && icons) &&
                !(
                  head!.right <= icons!.left + 1 ||
                  icons!.right <= head!.left + 1 ||
                  head!.bottom <= icons!.top + 1 ||
                  icons!.bottom <= head!.top + 1
                );
              return {
                id: card.getAttribute('data-nodes-host-card'),
                height: cardRect.height,
                buttonsInside: buttons.every(
                  (rect) =>
                    rect.left >= cardRect.left - 1 &&
                    rect.right <= cardRect.right + 1 &&
                    rect.top >= cardRect.top - 1 &&
                    rect.bottom <= cardRect.bottom + 1,
                ),
                metrics,
                overlaps,
                cardOverflow: card.scrollWidth > card.clientWidth + 1,
              };
            },
          );
          return {
            cards,
            pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          };
        });
        assert.equal(audit.pageOverflow, false, `${theme} ${width}px page overflow`);
        assert.equal(audit.cards.length, 2);
        for (const card of audit.cards) {
          assert.equal(card.cardOverflow, false, `${theme} ${width}px ${card.id} overflow`);
          assert.equal(card.buttonsInside, true, `${theme} ${width}px ${card.id} button containment`);
          assert.equal(card.overlaps, false, `${theme} ${width}px ${card.id} header overlap`);
          assert.ok(card.metrics.length >= 5);
          for (const height of card.metrics) {
            const expectedHeight = width <= 640 ? 104 : 112;
            assert.ok(
              Math.abs(height - expectedHeight) <= 1,
              `${theme} ${width}px metric height ${height}, expected ${expectedHeight}`,
            );
          }
        }
        assert.ok(
          Math.abs(audit.cards[0]!.height - audit.cards[1]!.height) <= 2,
          `${theme} ${width}px win/remote card heights should align`,
        );
        if (theme === 'light') {
          await layoutPage.screenshot({
            path: `artifacts/issue-431-host-status/nodes-${width}.png`,
            fullPage: true,
          });
        }
      }
    }

    await layoutPage.setViewportSize({ width: 390, height: 1000 });
    const before = await layoutPage.locator('[data-nodes-host-card="win"]').boundingBox();
    await layoutPage
      .locator('[data-nodes-host-card="win"] [data-metric-tile="cpu"] .nodes-metric__detail')
      .evaluate((element) => {
        element.textContent = 'Intel Core Ultra 9 285H '.repeat(24);
      });
    const after = await layoutPage.locator('[data-nodes-host-card="win"]').boundingBox();
    assert.ok(before && after);
    assert.ok(Math.abs(before!.height - after!.height) <= 1, 'long CPU model must not grow the card');
    await layoutPage.screenshot({
      path: 'artifacts/issue-431-host-status/long-cpu-390.png',
      fullPage: true,
    });
    await layoutPage.close();

    let releaseTelemetry!: () => void;
    let releaseProviders!: () => void;
    let releaseProbe!: () => void;
    let releaseClaudeRetry!: () => void;
    const telemetryGate = new Promise<void>((resolve) => {
      releaseTelemetry = resolve;
    });
    const providerGate = new Promise<void>((resolve) => {
      releaseProviders = resolve;
    });
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const claudeRetryGate = new Promise<void>((resolve) => {
      releaseClaudeRetry = resolve;
    });
    let remoteTelemetryCalls = 0;
    let remoteProbeCalls = 0;
    let remoteClaudeCalls = 0;
    const slowPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors: string[] = [];
    slowPage.on('pageerror', (error) => errors.push(error.message));
    await slowPage.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'zh-CN'));
    await slowPage.route('**/api/**', async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (!pathname.startsWith('/api/')) return route.continue();
      if (await fulfillBaseApi(route, pathname)) return;
      if (pathname === '/api/hosts/provider-auth') {
        await route.fulfill({ json: failureAuthMatrix() });
        return;
      }
      const telemetryMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/telemetry$/);
      if (telemetryMatch) {
        const id = decodeURIComponent(telemetryMatch[1]!) as 'win' | 'remote';
        if (id === 'win') {
          await route.fulfill({ json: { telemetry: telemetryFor('win') } });
          return;
        }
        remoteTelemetryCalls += 1;
        if (remoteTelemetryCalls === 1) {
          await telemetryGate;
          await fulfillSafe(route, { json: { telemetry: telemetryFor('remote') } });
          return;
        }
        if (remoteTelemetryCalls >= 3) {
          await fulfillSafe(route, {
            json: {
              telemetry: {
                ...telemetryFor('remote'),
                status: 'offline',
                sampledAt: now - 30_000,
                error: null,
              },
            },
          });
          return;
        }
        await fulfillSafe(route, {
          status: 504,
          json: { error: 'Telemetry timed out', code: 'upstream_failed' },
        });
        return;
      }
      const providerMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/providers\/([^/]+)\/probe$/);
      if (providerMatch) {
        const hostId = decodeURIComponent(providerMatch[1]!);
        const provider = decodeURIComponent(providerMatch[2]!) as ProviderId;
        if (hostId === 'remote' && provider === 'claude-code') remoteClaudeCalls += 1;
        if (hostId === 'remote') {
          await (provider === 'claude-code' && remoteClaudeCalls > 1
            ? claudeRetryGate
            : providerGate);
        }
        await fulfillSafe(route, {
          json:
            hostId === 'remote' && provider === 'claude-code'
              ? {
                  ...providerProbe(provider, hostId),
                  availability: 'missing',
                  version: null,
                  loginStatus: null,
                  error: 'CLI unavailable',
                  errorKind: 'cli-missing',
                }
              : hostId === 'remote' && provider === 'agy'
                ? {
                    ...providerProbe(provider, hostId),
                    availability: 'unsupported',
                    version: null,
                    loginStatus: null,
                    error: 'not configured',
                    errorKind: 'not-configured',
                  }
                : providerProbe(provider, hostId),
        });
        return;
      }
      const hostProbeMatch = pathname.match(/^\/api\/hosts\/([^/]+)\/probe$/);
      if (hostProbeMatch) {
        const hostId = decodeURIComponent(hostProbeMatch[1]!);
        if (hostId === 'remote') {
          remoteProbeCalls += 1;
          if (remoteProbeCalls === 1) await probeGate;
        }
        await fulfillSafe(route, {
          json:
            hostId === 'remote' && remoteProbeCalls > 1
              ? { ok: false, kind: 'unreachable', detail: 'connection refused' }
              : {
                  ok: true,
                  sshReachable: true,
                  detail: 'connected',
                  latencyMs: 4,
                  codexVersion: '0.172.0',
                },
        });
        return;
      }
      await route.fulfill({ json: {} });
    });

    const startedAt = Date.now();
    await slowPage.goto(fixtureUrl, { waitUntil: 'domcontentloaded' });
    await slowPage.locator('[data-nodes-host-card="win"]').waitFor({ timeout: 3_000 });
    await slowPage.locator('[data-nodes-host-card="remote"]').waitFor({ timeout: 3_000 });
    assert.ok(Date.now() - startedAt < 3_000, 'a held Host request must not delay first paint');
    await slowPage.locator('[data-nodes-host-card="win"] [data-nodes-telemetry-state="success"]').waitFor();
    await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="loading"]').waitFor();
    assert.ok(await slowPage.locator('[data-nodes-skip-telemetry="remote"]').isVisible());
    await slowPage.screenshot({
      path: 'artifacts/issue-431-host-status/slow-loading-1440.png',
      fullPage: true,
    });

    await slowPage.locator('.canvas-card__actions .button--accent').first().click();
    assert.deepEqual(
      await slowPage.evaluate(() => (window as typeof window & { __nodesEvents?: string[] }).__nodesEvents),
      ['add-host'],
    );

    await slowPage.locator('[data-nodes-refresh-cli="win"]').click();
    await slowPage.locator('[data-nodes-cli-row="win:codex"][data-cli-phase="success"]').waitFor();
    await slowPage.locator('[data-nodes-cli-row="win:agy"][data-cli-phase="success"]').waitFor();
    assert.equal(
      await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="loading"]').count(),
      1,
    );

    await slowPage.locator('[data-node-probe="win"]').click();
    await slowPage.locator('[data-nodes-probe-state="win"][data-probe-phase="success"]').waitFor();
    await slowPage.locator('[data-node-probe="remote"]').click();
    await slowPage.locator('[data-nodes-probe-state="remote"][data-probe-phase="loading"]').waitFor();
    await slowPage.locator('[data-node-skip-probe="remote"]').click();
    await slowPage.locator('[data-nodes-probe-state="remote"][data-probe-phase="skipped"]').waitFor();
    assert.ok(await slowPage.locator('[data-node-retry-probe="remote"]').isVisible());
    await slowPage.locator('[data-node-retry-probe="remote"]').click();
    await slowPage.locator('[data-nodes-probe-state="remote"][data-probe-phase="error"]').waitFor();
    assert.ok(await slowPage.locator('[data-node-retry-probe="remote"]').isVisible());

    await slowPage.locator('[data-nodes-skip-telemetry="remote"]').click();
    await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="skipped"]').waitFor();
    await slowPage.setViewportSize({ width: 390, height: 1000 });
    await slowPage.locator('[data-nodes-retry-telemetry="remote"]').click();
    await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="timeout"]').waitFor();
    assert.match(
      await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="timeout"]').innerText(),
      /遥测请求超时/,
    );
    assert.ok(await slowPage.locator('[data-nodes-retry-telemetry="remote"]').isVisible());
    assert.ok(await slowPage.locator('[data-nodes-skip-telemetry="remote"]').isVisible());
    await slowPage.locator('[data-nodes-host-card="remote"]').screenshot({
      path: 'artifacts/issue-431-host-status/timeout-390.png',
    });
    await slowPage.locator('[data-nodes-retry-telemetry="remote"]').click();
    await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="error"]').waitFor();
    assert.match(
      await slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="error"]').innerText(),
      /离线/,
    );

    await slowPage.locator('[data-nodes-cli-row="remote:codex"][data-cli-phase="loading"]').waitFor();
    await slowPage.locator('[data-nodes-cli-row="remote:agy"][data-cli-phase="loading"]').waitFor();
    await slowPage.locator('[data-nodes-cli-row="remote:claude-code"][data-cli-phase="loading"]').waitFor();
    for (const provider of ['agy', 'claude-code'] as const) {
      assert.doesNotMatch(
        await slowPage.locator(`[data-nodes-cli-row="remote:${provider}"]`).innerText(),
        /上次成功/,
      );
    }
    assert.match(
      await slowPage.locator('[data-nodes-cli-row="remote:codex"] .nodes-cli-row__meta').innerText(),
      /正在检测 Codex.*秒/,
    );
    await slowPage.locator('[data-cli-skip="remote:codex"]').click();
    await slowPage.locator('[data-nodes-cli-row="remote:codex"][data-cli-phase="skipped"]').waitFor();
    assert.equal(
      await slowPage.locator('[data-nodes-cli-row="remote:agy"][data-cli-phase="loading"]').count(),
      1,
    );
    assert.equal(
      await slowPage.locator('[data-nodes-cli-row="win:codex"][data-cli-phase="success"]').count(),
      1,
    );
    releaseProviders();
    await Promise.all([
      slowPage.locator('[data-nodes-cli-row="remote:claude-code"][data-cli-phase="error"]').waitFor(),
      slowPage.locator('[data-nodes-cli-row="remote:agy"][data-cli-phase="error"]').waitFor(),
    ]);
    assert.ok(await slowPage.locator('[data-cli-retry="remote:claude-code"]').isVisible());
    for (const provider of ['agy', 'claude-code'] as const) {
      assert.doesNotMatch(
        await slowPage.locator(`[data-nodes-cli-row="remote:${provider}"]`).innerText(),
        /上次成功/,
      );
    }
    await slowPage.locator('[data-cli-retry="remote:claude-code"]').click();
    await slowPage.locator('[data-nodes-cli-row="remote:claude-code"][data-cli-phase="loading"]').waitFor();
    assert.doesNotMatch(
      await slowPage.locator('[data-nodes-cli-row="remote:claude-code"]').innerText(),
      /上次成功/,
    );
    releaseClaudeRetry();
    await slowPage.locator('[data-nodes-cli-row="remote:claude-code"][data-cli-phase="error"]').waitFor();
    assert.doesNotMatch(
      await slowPage.locator('[data-nodes-cli-row="remote:claude-code"]').innerText(),
      /上次成功/,
    );
    await slowPage.setViewportSize({ width: 640, height: 1000 });
    await slowPage.screenshot({
      path: 'artifacts/issue-431-host-status/failures-offline-640.png',
      fullPage: true,
    });
    await slowPage.locator('[data-node-skip-probe="remote"]').click();
    await slowPage.locator('[data-nodes-skip-telemetry="remote"]').click();
    await slowPage.locator('[data-cli-skip="remote:claude-code"]').click();
    await slowPage.locator('[data-cli-skip="remote:agy"]').click();
    await Promise.all([
      slowPage.locator('[data-nodes-probe-state="remote"][data-probe-phase="skipped"]').waitFor(),
      slowPage.locator('[data-nodes-host-card="remote"] [data-nodes-telemetry-state="skipped"]').waitFor(),
      slowPage.locator('[data-nodes-cli-row="remote:claude-code"][data-cli-phase="skipped"]').waitFor(),
      slowPage.locator('[data-nodes-cli-row="remote:agy"][data-cli-phase="skipped"]').waitFor(),
    ]);
    await slowPage.setViewportSize({ width: 390, height: 1000 });
    const skippedCard = slowPage.locator('[data-nodes-host-card="remote"]');
    await skippedCard.scrollIntoViewIfNeeded();
    await skippedCard.screenshot({
      path: 'artifacts/issue-431-host-status/skipped-390.png',
    });
    assert.deepEqual(errors, []);

    releaseTelemetry();
    releaseProbe();
    await slowPage.close();
  } finally {
    await browser.close();
    await vite.close();
    await new Promise<void>((resolve) => listener.server.close(() => resolve()));
  }
});

test('#590 HostResourceCard avoids contradictory unprobed copy for online local and telemetry-reachable remote hosts', () => {
  const baseProps = (overrides: Partial<HostResourceCardProps>): HostResourceCardProps => ({
    host: winHost,
    sample: telemetryFor('win'),
    probe: null,
    cliGroup: null,
    telemetryGraceMs: 15_000,
    paused: false,
    metrics: TELEMETRY_DEFAULT_METRICS,
    toggleBusy: false,
    telemetryState: idleJob(),
    probeState: idleJob(),
    onProbe: () => {},
    onRefreshCli: () => {},
    onToggleHost: () => {},
    onEditHost: () => {},
    ...overrides,
  });

  try {
    for (const [locale, expectedLocal, expectedRemote, expectedUnprobed] of [
      [
        'zh-CN',
        '本机直连 · 正常',
        '遥测在线 · 可点击探测校验 CLI',
        '尚未探测连接',
      ],
      [
        'en-US',
        'Local Gateway · Connected',
        'Reachable via telemetry · Probe to verify CLI',
        'Connection not probed yet',
      ],
    ] as const) {
      setLocale(locale);

      // Online local host without manual probe shows consistent connected state.
      const localHtml = renderToStaticMarkup(createElement(HostResourceCard, baseProps({})));
      assert.match(localHtml, /nodes-host-probe-line--ok/);
      assert.match(localHtml, /data-probe-phase="idle"/);
      assert.ok(localHtml.includes(expectedLocal), `${locale}: local connected copy`);
      assert.equal(localHtml.includes(expectedUnprobed), false, `${locale}: local must not say unprobed`);

      // Online remote host with valid telemetry shows non-contradictory reachable copy.
      const remoteTelemetryHtml = renderToStaticMarkup(
        createElement(
          HostResourceCard,
          baseProps({ host: remoteHost, sample: telemetryFor('remote') }),
        ),
      );
      assert.match(remoteTelemetryHtml, /nodes-host-probe-line--ok/);
      assert.match(remoteTelemetryHtml, /data-probe-phase="idle"/);
      assert.ok(remoteTelemetryHtml.includes(expectedRemote), `${locale}: remote telemetry copy`);
      assert.equal(remoteTelemetryHtml.includes(expectedUnprobed), false, `${locale}: remote with telemetry must not say unprobed`);

      // Remote host without telemetry sample or unconfirmed host keeps unprobed copy;
      // strictly offline host with no sample renders the single unified offline empty panel.
      for (const unconfirmedProps of [
        baseProps({ host: remoteHost, sample: null }),
        baseProps({
          host: remoteHost,
          sample: { ...telemetryFor('remote'), status: 'offline' },
        }),
      ]) {
        const unprobedHtml = renderToStaticMarkup(createElement(HostResourceCard, unconfirmedProps));
        assert.match(unprobedHtml, /nodes-host-probe-line--muted/);
        assert.ok(unprobedHtml.includes(expectedUnprobed), `${locale}: unconfirmed host keeps unprobed copy`);
      }

      const offlineEmptyHtml = renderToStaticMarkup(
        createElement(
          HostResourceCard,
          baseProps({
            host: { ...remoteHost, status: 'offline', hostReachable: false },
            sample: null,
          }),
        ),
      );
      assert.match(offlineEmptyHtml, /data-nodes-offline-empty="remote"/);
      assert.equal(offlineEmptyHtml.includes(expectedUnprobed), false, `${locale}: offline host must not show contradictory unprobed line`);

      // Disabled and explicit manual probe states still override idle fallback.
      const disabledHtml = renderToStaticMarkup(
        createElement(HostResourceCard, baseProps({ host: { ...winHost, enabled: false } })),
      );
      assert.match(disabledHtml, /data-probe-phase="disabled"/);
      assert.equal(disabledHtml.includes(expectedLocal), false);

      const errorHtml = renderToStaticMarkup(
        createElement(
          HostResourceCard,
          baseProps({ probe: { ok: false, kind: 'unreachable', detail: 'boom' } }),
        ),
      );
      assert.match(errorHtml, /data-probe-phase="error"/);
      assert.equal(errorHtml.includes(expectedLocal), false);

      const timeoutHtml = renderToStaticMarkup(
        createElement(
          HostResourceCard,
          baseProps({ probeState: failJob(startJob(idleJob(), now - 1_000), 'timeout', 'timed out', now) }),
        ),
      );
      assert.match(timeoutHtml, /data-probe-phase="timeout"/);
      assert.equal(timeoutHtml.includes(expectedLocal), false);

      const skippedHtml = renderToStaticMarkup(
        createElement(HostResourceCard, baseProps({ probeState: skipJob(idleJob(), now) })),
      );
      assert.match(skippedHtml, /data-probe-phase="skipped"/);
      assert.equal(skippedHtml.includes(expectedLocal), false);
    }
  } finally {
    setLocale('en-US');
  }
});
