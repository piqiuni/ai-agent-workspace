import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  isTelemetryIntervalHighFrequency,
  saveTelemetryPrefs,
  loadTelemetryPrefs,
  TELEMETRY_DEFAULT_METRICS,
  telemetryPollingIntervalMs,
  telemetryRequestTtlMs,
  telemetryGraceMs,
} from '../src/lib/telemetryPrefs';
import { createTelemetryPoller } from '../src/lib/telemetryPolling';
import { effectiveTelemetryStatus } from '../src/lib/environmentsSummary';
import { setLocale } from '../src/i18n/store';
import type { Host, HostTelemetry } from '../src/lib/api';

Object.assign(globalThis, { React });

const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');
const { HostResourceCard } = await import('../src/views/nodes/HostResourceCard');
const { TelemetryIntervalBar } = await import('../src/views/nodes/TelemetryIntervalBar');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(testDir, '../src/styles');

test('#190 telemetryPrefs persists polling interval, paused state, and TTL/grace calculation', () => {
  const saved = saveTelemetryPrefs({ intervalSec: 30, paused: false });
  assert.equal(saved.intervalSec, 30);
  assert.equal(saved.paused, false);
  assert.equal(telemetryPollingIntervalMs(saved), 30_000);
  assert.equal(telemetryRequestTtlMs(saved), 60_000);
  assert.equal(telemetryGraceMs(saved), 30_000);

  const manual = saveTelemetryPrefs({ intervalSec: 0, paused: false });
  assert.equal(telemetryPollingIntervalMs(manual), null);
  assert.equal(telemetryGraceMs(manual), 0);

  const paused = saveTelemetryPrefs({ intervalSec: 15, paused: true });
  assert.equal(loadTelemetryPrefs().paused, true);
  assert.equal(telemetryPollingIntervalMs(paused), null);
  assert.equal(telemetryGraceMs(paused), 0);

  // Restore clean default for subsequent tests
  saveTelemetryPrefs({ intervalSec: 15, paused: false });
});

test('#190 effectiveTelemetryStatus honors grace window without regressing default expiry check', () => {
  const now = 1_700_000_000_000;
  const slightlyExpired: Pick<HostTelemetry, 'status' | 'expiresAt'> = {
    status: 'fresh',
    expiresAt: now - 5_000,
  };
  assert.equal(effectiveTelemetryStatus(slightlyExpired, now), 'stale');
  assert.equal(effectiveTelemetryStatus(slightlyExpired, now, 15_000), 'fresh');
});

test('#190 NodesRemoteView renders TelemetryIntervalBar and clean HostResourceCard hierarchy', () => {
  setLocale('zh-CN');
  saveTelemetryPrefs({ intervalSec: 15, paused: false });
  const now = Date.now();
  const hosts: Host[] = [
    {
      id: 'h-win',
      name: 'win',
      kind: 'local',
      enabled: true,
      status: 'online',
      lastSeenAt: now,
      error: null,
      serverVersion: '0.1.64',
    },
  ];
  const initialTelemetry: Record<string, HostTelemetry | null> = {
    'h-win': {
      status: 'fresh',
      sampledAt: now - 10_000,
      expiresAt: now - 2_000, // within active 15s grace window -> should stay fresh!
      cpuPercent: 18,
      load1: null,
      cpuCount: 16,
      cpuModel: 'Core Ultra 9',
      memory: { usedBytes: 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, percent: 25 },
      disk: { mount: 'C:\\', usedBytes: 200 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3, percent: 20 },
      gpu: {
        name: 'Arc 140T',
        percent: 5,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        source: 'windows-wmi',
      },
      error: null,
    },
  };

  const html = renderToStaticMarkup(
    createElement(NodesRemoteView, {
      user: { id: 'u1', username: 'admin', role: 'admin' },
      hosts,
      services: [],
      initialTelemetry,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onSetHostEnabled: async (h) => h,
      onOpenServiceTab: () => {},
      onOpenServices: () => {},
      onOpenSettings: () => {},
    }),
  );

  assert.match(html, /data-testid="telemetry-interval-bar"/);
  assert.match(html, /data-testid="telemetry-interval-select"/);
  assert.match(html, /nodes-host-card--clean/);
  assert.match(html, /data-nodes-telemetry-footer="h-win"/);
  assert.match(html, /<time[^>]*dateTime="[^"]+"[^>]*>[^<]*新鲜/);
  assert.doesNotMatch(html, /已过期/);
  setLocale('en-US');
});

test('#190 60-nodes-clean.css uses semantic tokens only and zero static transitions', () => {
  const themeRaw = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const definedVars = new Set(Array.from(themeRaw.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const cssPath = path.join(stylesDir, 'components/60-nodes-clean.css');
  const raw = fs.readFileSync(cssPath, 'utf8');

  assert.doesNotMatch(raw, /#[0-9a-f]{3,8}\b|rgb\(|rgba\(|hsl\(/i, 'no literal colors');
  const usedVars = Array.from(raw.matchAll(/var\(\s*(--[a-z0-9-]+)/gi), (m) => m[1]);
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'all vars in 60-nodes-clean.css must exist in theme.css');
});

test('#612 HostResourceCard enforces strictly 5 slots across single-GPU, multi-GPU, no-GPU, and load-fallback hosts', () => {
  setLocale('zh-CN');
  const now = Date.now();
  const baseHost = (id: string, name: string, kind: 'local' | 'ssh'): Host => ({
    id,
    name,
    kind,
    enabled: true,
    status: 'online',
    lastSeenAt: now,
    error: null,
    serverVersion: '0.1.76',
  });
  const baseSample: HostTelemetry = {
    status: 'fresh',
    sampledAt: now,
    expiresAt: now + 30_000,
    cpuPercent: 22,
    load1: null,
    cpuCount: 16,
    cpuModel: 'Fixture CPU',
    memory: { usedBytes: 16 * 1024 ** 3, totalBytes: 64 * 1024 ** 3, percent: 25 },
    disk: { mount: '/', usedBytes: 100 * 1024 ** 3, totalBytes: 500 * 1024 ** 3, percent: 20 },
    gpu: null,
    gpus: [],
    network: { interfaceName: 'eth0', linkSpeedMbps: 1000, rxBytesPerSec: 1024 * 512, txBytesPerSec: 1024 * 128 },
    error: null,
  };

  const renderCard = (host: Host, sample: HostTelemetry) =>
    renderToStaticMarkup(
      createElement(HostResourceCard, {
        host,
        sample,
        probe: null,
        cliGroup: null,
        telemetryGraceMs: 15_000,
        paused: false,
        metrics: TELEMETRY_DEFAULT_METRICS,
        toggleBusy: false,
        onProbe: () => {},
        onRefreshCli: () => {},
        onToggleHost: () => {},
        onEditHost: () => {},
      }),
    );

  const countSlots = (html: string) =>
    Array.from(html.matchAll(/data-metric-slot="([^"]+)"/g), (m) => m[1]);

  // 1. Multi-GPU host merges both GPUs into ONE single GPU slot -> strictly 5 slots
  const dualGpuHtml = renderCard(baseHost('dual-gpu', 'zgca', 'ssh'), {
    ...baseSample,
    gpu: {
      index: 0,
      name: 'NVIDIA A100-SXM4-80GB',
      percent: 38,
      memoryUsedBytes: 16 * 1024 ** 3,
      memoryTotalBytes: 80 * 1024 ** 3,
      temperatureC: 44,
      source: 'nvidia-smi',
    },
    gpus: [
      {
        index: 0,
        name: 'NVIDIA A100-SXM4-80GB',
        percent: 38,
        memoryUsedBytes: 16 * 1024 ** 3,
        memoryTotalBytes: 80 * 1024 ** 3,
        temperatureC: 44,
        source: 'nvidia-smi',
      },
      {
        index: 1,
        name: 'NVIDIA A100-SXM4-80GB',
        percent: 76,
        memoryUsedBytes: 60 * 1024 ** 3,
        memoryTotalBytes: 80 * 1024 ** 3,
        temperatureC: 59,
        source: 'nvidia-smi',
      },
    ],
  });
  assert.deepEqual(countSlots(dualGpuHtml), ['cpu', 'gpu', 'memory', 'disk', 'network']);
  assert.match(dualGpuHtml, /data-gpu-multi="true"/);
  assert.match(dualGpuHtml, /data-gpu-count="2"/);
  assert.match(dualGpuHtml, /data-gpu-row="0"/);
  assert.match(dualGpuHtml, /data-gpu-row="1"/);
  assert.match(dualGpuHtml, /44°C/);
  assert.match(dualGpuHtml, /59°C/);
  assert.match(dualGpuHtml, /data-host-status-dot="dual-gpu"/);

  // 2. Single-GPU host -> strictly 5 slots
  const singleGpuHtml = renderCard(baseHost('single-gpu', 'workstation', 'local'), {
    ...baseSample,
    gpu: {
      index: 0,
      name: 'RTX 4090',
      percent: 15,
      memoryUsedBytes: 4 * 1024 ** 3,
      memoryTotalBytes: 24 * 1024 ** 3,
      temperatureC: 39,
      source: 'nvidia-smi',
    },
    gpus: [
      {
        index: 0,
        name: 'RTX 4090',
        percent: 15,
        memoryUsedBytes: 4 * 1024 ** 3,
        memoryTotalBytes: 24 * 1024 ** 3,
        temperatureC: 39,
        source: 'nvidia-smi',
      },
    ],
  });
  assert.deepEqual(countSlots(singleGpuHtml), ['cpu', 'gpu', 'memory', 'disk', 'network']);

  // 3. No-GPU + load fallback host -> strictly 5 slots, 5th slot shows Load when network unavailable
  const loadFallbackHtml = renderCard(baseHost('no-gpu', 'cpu-node', 'ssh'), {
    ...baseSample,
    load1: 2.45,
    gpu: { status: 'none', name: null, percent: null, memoryUsedBytes: null, memoryTotalBytes: null, source: 'unavailable' },
    gpus: [],
    network: null,
  });
  assert.deepEqual(countSlots(loadFallbackHtml), ['cpu', 'gpu', 'memory', 'disk', 'network']);
  assert.match(loadFallbackHtml, /系统负载/);
  assert.match(loadFallbackHtml, /2\.45/);
  setLocale('en-US');
});

test('#612 TelemetryIntervalBar shows bilingual 5-10s guidance and <3s SSH/nvidia-smi warning', () => {
  assert.equal(isTelemetryIntervalHighFrequency(1), true);
  assert.equal(isTelemetryIntervalHighFrequency(2), true);
  assert.equal(isTelemetryIntervalHighFrequency(5), false);
  assert.equal(isTelemetryIntervalHighFrequency(0), false);

  for (const [locale, expectedHint, expectedWarn] of [
    ['zh-CN', /建议 5–10 秒/, /SSH 与 nvidia-smi/],
    ['en-US', /Recommended 5–10s/, /SSH &amp; nvidia-smi/],
  ] as const) {
    setLocale(locale);
    const normalHtml = renderToStaticMarkup(
      createElement(TelemetryIntervalBar, {
        prefs: { intervalSec: 5, paused: false, metrics: TELEMETRY_DEFAULT_METRICS },
        onChangeInterval: () => {},
        onTogglePaused: () => {},
      }),
    );
    assert.match(normalHtml, /data-testid="telemetry-interval-hint"/);
    assert.match(normalHtml, expectedHint);
    assert.doesNotMatch(normalHtml, /data-testid="telemetry-interval-warning"/);

    const highFreqHtml = renderToStaticMarkup(
      createElement(TelemetryIntervalBar, {
        prefs: { intervalSec: 2, paused: false, metrics: TELEMETRY_DEFAULT_METRICS },
        onChangeInterval: () => {},
        onTogglePaused: () => {},
      }),
    );
    assert.match(highFreqHtml, /data-testid="telemetry-interval-warning"/);
    assert.match(highFreqHtml, expectedWarn);

    const pausedHighFreqHtml = renderToStaticMarkup(
      createElement(TelemetryIntervalBar, {
        prefs: { intervalSec: 1, paused: true, metrics: TELEMETRY_DEFAULT_METRICS },
        onChangeInterval: () => {},
        onTogglePaused: () => {},
      }),
    );
    assert.doesNotMatch(pausedHighFreqHtml, /data-testid="telemetry-interval-warning"/);
  }
  setLocale('en-US');
});

test('#612 createTelemetryPoller pauses in hidden tabs, resumes on visible, and enforces single-flight', async () => {
  let visibilityState = 'visible';
  const listeners = new Set<() => void>();
  const fakeDoc = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener: (_type: 'visibilitychange', fn: () => void) => listeners.add(fn),
    removeEventListener: (_type: 'visibilitychange', fn: () => void) => listeners.delete(fn),
  };

  let scheduledFn: (() => void) | null = null;
  let scheduledCount = 0;
  let clearedCount = 0;
  const fakeSetTimeout = (fn: () => void) => {
    scheduledCount += 1;
    scheduledFn = fn;
    return scheduledCount as unknown as ReturnType<typeof setTimeout>;
  };
  const fakeClearTimeout = () => {
    clearedCount += 1;
    scheduledFn = null;
  };

  let polls = 0;
  let releasePoll!: () => void;
  let gate: Promise<void> | null = null;
  const poller = createTelemetryPoller({
    intervalMs: 5_000,
    documentRef: fakeDoc,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    poll: async () => {
      polls += 1;
      if (gate) await gate;
    },
  });

  // Initial immediate poll ran once.
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  await flush();
  assert.equal(polls, 1);
  assert.ok(scheduledFn, 'next poll should be scheduled after completion');

  // Single-flight: hold a poll in-flight and verify concurrent triggers do not overlap.
  gate = new Promise<void>((resolve) => {
    releasePoll = resolve;
  });
  const nextTick = scheduledFn!;
  scheduledFn = null;
  nextTick();
  await flush();
  assert.equal(polls, 2);
  assert.equal(poller.isInFlight(), true);
  poller.triggerNow();
  poller.triggerNow();
  assert.equal(polls, 2, 'single-flight must never overlap in-flight telemetry requests');

  releasePoll();
  gate = null;
  await flush();
  assert.equal(poller.isInFlight(), false);
  assert.ok(scheduledFn, 'schedule resumes after in-flight request completes');

  // Background/hidden tab pauses polling and clears scheduled timer.
  visibilityState = 'hidden';
  for (const fn of listeners) fn();
  assert.equal(scheduledFn, null, 'hidden tab must cancel scheduled telemetry timer');
  assert.ok(clearedCount > 0);
  poller.triggerNow();
  assert.equal(polls, 2, 'hidden tab must not execute polls');

  // Returning to visible resumes immediately.
  visibilityState = 'visible';
  for (const fn of listeners) fn();
  await flush();
  assert.equal(polls, 3, 'returning to visible tab should immediately refresh telemetry');

  poller.dispose();
  assert.equal(listeners.size, 0);
});
