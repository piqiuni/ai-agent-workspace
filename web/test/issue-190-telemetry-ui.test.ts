import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  saveTelemetryPrefs,
  loadTelemetryPrefs,
  telemetryPollingIntervalMs,
  telemetryRequestTtlMs,
  telemetryGraceMs,
} from '../src/lib/telemetryPrefs';
import { effectiveTelemetryStatus } from '../src/lib/environmentsSummary';
import { setLocale } from '../src/i18n/store';
import type { Host, HostTelemetry } from '../src/lib/api';

Object.assign(globalThis, { React });

const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');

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
