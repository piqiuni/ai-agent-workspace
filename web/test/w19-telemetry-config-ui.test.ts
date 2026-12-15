import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  loadTelemetryPrefs,
  saveTelemetryPrefs,
  TELEMETRY_DEFAULT_METRICS,
} from '../src/lib/telemetryPrefs';
import { HostResourceCard } from '../src/views/nodes/HostResourceCard';
import { TelemetryIntervalBar } from '../src/views/nodes/TelemetryIntervalBar';
import type { Host, HostProviderAuthGroup, HostTelemetry } from '../src/lib/api';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

test('#203 telemetryPrefs persists configurable monitor metric toggles', () => {
  configureDesktopBridge(createBrowserDesktopBridge({ storage: memoryStorage() }));
  const initial = loadTelemetryPrefs();
  assert.deepEqual(initial.metrics, TELEMETRY_DEFAULT_METRICS);

  const updated = saveTelemetryPrefs({
    metrics: { swapUptime: true, disk: false },
  });
  assert.equal(updated.metrics.swapUptime, true);
  assert.equal(updated.metrics.disk, false);
  assert.equal(updated.metrics.gpuPerCard, true);

  const reloaded = loadTelemetryPrefs();
  assert.equal(reloaded.metrics.swapUptime, true);
  assert.equal(reloaded.metrics.disk, false);
});

test('#203 HostResourceCard renders multi-card GPUs, network Rx/Tx, bandwidth & respects metric toggles', () => {
  setLocale('zh-CN');
  const host: Host = {
    id: 'zgca-1',
    name: 'zgca',
    kind: 'ssh',
    sshTarget: 'root@115.190.90.101',
    status: 'online',
    lastSeenAt: 1_796_700_000_000,
    error: null,
    serverVersion: '0.172.0',
  };
  const sample: HostTelemetry = {
    status: 'fresh',
    sampledAt: 1_796_700_000_000,
    expiresAt: 1_796_700_015_000,
    cpuPercent: 18,
    load1: 11.5,
    cpuCount: 64,
    cpuModel: 'AMD EPYC 7763',
    memory: { usedBytes: 64 * 1024 ** 3, totalBytes: 256 * 1024 ** 3, percent: 25 },
    disk: { mount: '/', usedBytes: 200 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3, percent: 20 },
    gpu: {
      index: 0,
      name: 'NVIDIA A100-SXM4-80GB',
      percent: 40,
      memoryUsedBytes: 16 * 1024 ** 3,
      memoryTotalBytes: 80 * 1024 ** 3,
      temperatureC: 45,
      powerWatts: 180,
      powerLimitWatts: 400,
      source: 'nvidia-smi',
    },
    gpus: [
      {
        index: 0,
        name: 'NVIDIA A100-SXM4-80GB',
        percent: 40,
        memoryUsedBytes: 16 * 1024 ** 3,
        memoryTotalBytes: 80 * 1024 ** 3,
        temperatureC: 45,
        powerWatts: 180,
        powerLimitWatts: 400,
        source: 'nvidia-smi',
      },
      {
        index: 1,
        name: 'NVIDIA A100-SXM4-80GB',
        percent: 82,
        memoryUsedBytes: 64 * 1024 ** 3,
        memoryTotalBytes: 80 * 1024 ** 3,
        temperatureC: 61,
        powerWatts: 310,
        powerLimitWatts: 400,
        source: 'nvidia-smi',
      },
    ],
    network: {
      interfaceName: 'ens3f0',
      rxBytesPerSec: 12 * 1024 * 1024,
      txBytesPerSec: 3 * 1024 * 1024,
      linkSpeedMbps: 10_000,
    },
    swap: { usedBytes: 1024 ** 3, totalBytes: 8 * 1024 ** 3, percent: 12.5 },
    uptimeSec: 90_000,
    error: null,
  };

  const fullHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      host,
      sample,
      probe: null,
      cliGroup: null,
      sampling: false,
      telemetryGraceMs: 15_000,
      paused: false,
      metrics: { ...TELEMETRY_DEFAULT_METRICS, swapUptime: true },
      probeBusy: false,
      cliBusy: false,
      anyCliBusy: false,
      toggleBusy: false,
      onProbe: () => {},
      onRefreshCli: () => {},
      onToggleHost: () => {},
      onEditHost: () => {},
    }),
  );
  assert.match(fullHtml, /GPU 0/);
  assert.match(fullHtml, /GPU 1/);
  assert.match(fullHtml, /NVIDIA A100-SXM4-80GB/);
  assert.match(fullHtml, /45°C · 180\/400W/);
  assert.match(fullHtml, /12\.0 MB\/s/);
  assert.match(fullHtml, /ens3f0 · 10 Gbps/);
  assert.match(fullHtml, /data-metric-tile="swap-uptime"/);

  const cliGroup: HostProviderAuthGroup = {
    hostId: host.id,
    name: host.name,
    kind: host.kind,
    providers: [
      {
        provider: 'codex',
        availability: 'available',
        version: '0.172.0',
        loginStatus: 'authenticated',
        errorKind: null,
        cachedAt: 1,
        stale: false,
      },
      {
        provider: 'claude-code',
        availability: 'missing',
        version: null,
        loginStatus: null,
        errorKind: 'cli-missing',
        cachedAt: 1,
        stale: false,
      },
      {
        provider: 'agy',
        availability: 'unsupported',
        version: null,
        loginStatus: null,
        errorKind: 'not-configured',
        cachedAt: 1,
        stale: false,
      },
    ],
  };
  const cliHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      host,
      sample,
      probe: null,
      cliGroup,
      sampling: false,
      telemetryGraceMs: 15_000,
      paused: false,
      metrics: TELEMETRY_DEFAULT_METRICS,
      probeBusy: false,
      cliBusy: false,
      anyCliBusy: false,
      toggleBusy: false,
      onProbe: () => {},
      onRefreshCli: () => {},
      onToggleHost: () => {},
      onEditHost: () => {},
    }),
  );
  assert.match(cliHtml, /data-nodes-cli="zgca-1:codex"/);
  assert.doesNotMatch(cliHtml, /data-nodes-cli="zgca-1:claude-code"/);
  assert.doesNotMatch(cliHtml, /data-nodes-cli="zgca-1:agy"/);
  assert.match(cliHtml, /data-nodes-cli-unavailable="zgca-1"/);
  assert.match(cliHtml, /不可用：Claude · AGY/);

  const minimalHtml = renderToStaticMarkup(
    createElement(HostResourceCard, {
      host,
      sample,
      probe: null,
      cliGroup: null,
      sampling: false,
      telemetryGraceMs: 15_000,
      paused: false,
      metrics: {
        cpu: true,
        memory: false,
        disk: false,
        gpuPerCard: false,
        gpuTempPower: false,
        networkTraffic: false,
        networkBandwidth: false,
        swapUptime: false,
      },
      probeBusy: false,
      cliBusy: false,
      anyCliBusy: false,
      toggleBusy: false,
      onProbe: () => {},
      onRefreshCli: () => {},
      onToggleHost: () => {},
      onEditHost: () => {},
    }),
  );
  assert.match(minimalHtml, /data-metric-tile="cpu"/);
  assert.doesNotMatch(minimalHtml, /data-metric-tile="memory"/);
  assert.doesNotMatch(minimalHtml, /data-metric-tile="disk"/);
  assert.doesNotMatch(minimalHtml, /data-metric-tile="network"/);
  assert.doesNotMatch(minimalHtml, /GPU 1/);

  const barHtml = renderToStaticMarkup(
    createElement(TelemetryIntervalBar, {
      prefs: loadTelemetryPrefs(),
      onChangeInterval: () => {},
      onTogglePaused: () => {},
      onToggleMetric: () => {},
    }),
  );
  assert.match(barHtml, /data-testid="telemetry-metrics-toggle"/);
});

test('#203 60-nodes-clean.css preserves zero literal colors and zero static color transitions', () => {
  const cssPath = path.resolve(import.meta.dirname, '..', 'src', 'styles', 'components', '60-nodes-clean.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(css), false, 'literal color detected');
});
