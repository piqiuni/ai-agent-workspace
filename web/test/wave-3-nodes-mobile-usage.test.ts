import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { buildQrSvgPath, encodeQrMatrix } from '../src/lib/qrSvg';
import { QrCodeSvg } from '../src/components/QrCodeSvg';
import { formatTelemetryGpuSummary } from '../src/lib/environmentsSummary';
import { HostCardMetrics } from '../src/views/nodes/HostCardMetrics';
import { NodesPairingTransportTabs } from '../src/views/nodes/NodesPairingTransportTabs';
import { NodesDeviceSlotsList } from '../src/views/nodes/NodesDeviceSlotsList';
import { TELEMETRY_DEFAULT_METRICS } from '../src/lib/telemetryPrefs';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import '../src/i18n/usageCatalogs';
import { tNow } from '../src/i18n/store';
import { AgentSpeedPanel } from '../src/views/usage/AgentSpeedPanel';

test('qrSvg produces valid square ISO 18004 matrix with finder patterns and SVG path', () => {
  const shortQr = encodeQrMatrix('http://192.168.1.20:8060');
  assert.equal(shortQr.size, 17 + shortQr.version * 4);
  assert.equal(shortQr.modules.length, shortQr.size);
  // Top-left 7x7 finder outer border corner & center dot
  assert.equal(shortQr.modules[0]![0], true);
  assert.equal(shortQr.modules[3]![3], true);
  assert.equal(shortQr.modules[1]![1], false);
  // Dark module at (4*version + 9, 8)
  assert.equal(shortQr.modules[4 * shortQr.version + 9]![8], true);

  const svg = buildQrSvgPath(shortQr.modules, 2);
  assert.equal(svg.viewBoxSize, shortQr.size + 4);
  assert.match(svg.path, /^M\d+ \d+h\d+v1h-\d+z/);

  const html = renderToStaticMarkup(
    createElement(QrCodeSvg, {
      value: JSON.stringify({ v: 1, origin: 'http://192.168.1.20:8060', code: 'abc123', expiresAt: 999 }),
      label: 'Pairing QR',
    }),
  );
  assert.match(html, /data-qr-code="true"/);
  assert.match(html, /aria-label="Pairing QR"/);
});

test('HostCardMetrics uses bounded 2-col grid for 4+ GPUs and summarizes multi-GPU when per-card is off', () => {
  setLocale('zh-CN');
  const gpus = Array.from({ length: 4 }, (_, i) => ({
    index: i,
    name: 'NVIDIA RTX 4090',
    percent: 20 + i * 15,
    memoryUsedBytes: 8 * 1024 ** 3,
    memoryTotalBytes: 24 * 1024 ** 3,
    source: 'nvidia-smi' as const,
  }));
  const sample = {
    status: 'fresh' as const,
    sampledAt: Date.now(),
    expiresAt: Date.now() + 15_000,
    cpuPercent: 32,
    load1: 1.5,
    cpuCount: 16,
    cpuModel: 'AMD EPYC',
    memory: null,
    disk: null,
    gpu: gpus[0]!,
    gpus,
    network: null,
    swap: null,
    uptimeSec: 1200,
    error: null,
  };
  const gridHtml = renderToStaticMarkup(
    createElement(HostCardMetrics, { sample, metrics: TELEMETRY_DEFAULT_METRICS }),
  );
  assert.match(gridHtml, /nodes-clean-metric--gpu-multi-wide/);
  assert.match(gridHtml, /nodes-clean-gpu-stack--grid/);
  assert.match(gridHtml, /data-gpu-layout="grid"/);

  const summary = formatTelemetryGpuSummary(sample, tNow);
  assert.equal(summary.valueLabel, '65%');
  assert.match(summary.detailLabel, /4× NVIDIA RTX 4090/);
});

test('NodesPairingTransportTabs and NodesDeviceSlotsList render 3 tabs, QR, and multi-slot device list', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(
      'div',
      null,
      createElement(NodesPairingTransportTabs, {
        hosts: [{ id: 'h1', name: 'Win11 Local', kind: 'local', enabled: true }],
        pairing: null,
        remoteEntry: null,
        pairingCode: 'test-code-123',
        pairingScope: [{ type: 'provider', id: 'codex' }],
        pairingBusy: false,
        onToggleScope: () => {},
        onSelectAllScope: () => {},
        onCreateIntent: () => {},
        onCancelIntent: () => {},
      }),
      createElement(NodesDeviceSlotsList, {
        isAdmin: true,
        hosts: [{ id: 'h1', name: 'Win11 Local', kind: 'local', enabled: true }],
        requests: [],
        devices: [
          {
            id: 'd1',
            displayLabel: 'iPhone 16 Pro',
            keyFingerprint: 'fp-1',
            status: 'active',
            createdAt: 1,
            updatedAt: 1,
            grants: [],
          },
        ],
        registryBusy: false,
        onApprove: () => {},
        onDeny: () => {},
        onRevoke: () => {},
      }),
    ),
  );
  assert.match(html, /data-pairing-tab="lan"/);
  assert.match(html, /data-pairing-tab="https"/);
  assert.match(html, /data-pairing-tab="e2ee"/);
  assert.match(html, /data-qr-code="true"/);
  assert.match(html, /已授权设备槽位（1 \/ 16）/);
  assert.match(html, /iPhone 16 Pro/);
});

test('AgentSpeedPanel stays <= 300 lines and uses shared SSE stream hook', () => {
  const panelPath = path.resolve(import.meta.dirname, '..', 'src', 'views', 'usage', 'AgentSpeedPanel.tsx');
  const src = fs.readFileSync(panelPath, 'utf8');
  assert.ok(src.split(/\r?\n/).length <= 300, 'AgentSpeedPanel.tsx must stay <= 300 lines');
  assert.match(src, /useAgentSpeedStream/);

  const hookSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'src', 'views', 'usage', 'useAgentSpeedStream.ts'),
    'utf8',
  );
  assert.match(hookSrc, /subscribeSharedSpeedStream/);

  setLocale('zh-CN');
  const html = renderToStaticMarkup(createElement(AgentSpeedPanel, { autoLoad: false }));
  assert.match(html, /SSE 实时订阅/);
});
