import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { configureHubClient, createHubClient, request } from '../src/lib/api/core';
import { pmApi } from '../src/lib/api/pm';
import { TELEMETRY_DEFAULT_METRICS } from '../src/lib/telemetryPrefs';
import type { HostTelemetry, LogicalProject } from '../src/lib/api';

Object.assign(globalThis, { React });

const { HostCardMetrics } = await import('../src/views/nodes/HostCardMetrics');
const { PlanSettingsBar } = await import('../src/views/plan/PlanSettingsBar');

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function extractSlotOrder(html: string): string[] {
  return [...html.matchAll(/data-metric-slot="([^"]+)"/g)].map((m) => m[1]!);
}

function makeSample(gpus: HostTelemetry['gpus']): HostTelemetry {
  return {
    status: 'fresh',
    sampledAt: Date.now(),
    expiresAt: Date.now() + 15_000,
    cpuPercent: 28,
    load1: 1.2,
    cpuCount: 16,
    cpuModel: 'AMD EPYC',
    memory: { usedBytes: 8e9, totalBytes: 32e9, percent: 25 },
    disk: { usedBytes: 120e9, totalBytes: 500e9, percent: 24, mount: '/' },
    gpu: gpus?.[0] ?? null,
    gpus,
    network: { interfaceName: 'eth0', rxBytesPerSec: 1024, txBytesPerSec: 512, linkSpeedMbps: 1000 },
    swap: { usedBytes: 1e9, totalBytes: 8e9, percent: 12.5 },
    uptimeSec: 3600,
    error: null,
  };
}

test('api core request() sets Content-Type: application/json for string bodies and pmApi mutations pass it explicitly', async () => {
  const seen: Array<{ path: string; method: string; contentType: string | null }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: 'http://test.local/api',
      fetcher: async (input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          path: String(input),
          method: init?.method ?? 'GET',
          contentType: headers.get('Content-Type'),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    }),
  );

  await request('/generic-put', { method: 'PUT', body: JSON.stringify({ hello: 'world' }) });
  await request('/generic-text', {
    method: 'PUT',
    headers: { 'Content-Type': 'text/plain' },
    body: 'raw-text',
  });
  await request('/generic-get');
  await pmApi.updatePmConfig('proj-1', { mode: 'github', syncGitHubBoard: true });
  await pmApi.updatePmItem('proj-1', 'MD-1', { status: 'done' });

  assert.equal(seen[0]?.contentType, 'application/json');
  assert.equal(seen[1]?.contentType, 'text/plain');
  assert.equal(seen[2]?.contentType, null);
  assert.equal(seen[3]?.contentType, 'application/json');
  assert.equal(seen[3]?.method, 'PUT');
  assert.equal(seen[4]?.contentType, 'application/json');
  assert.equal(seen[4]?.method, 'PATCH');
});

test('HostCardMetrics renders exact 2x3 row-major order (CPU, Memory, Disk, Network, GPU) for multi/single/no GPU and swapUptime last', () => {
  setLocale('zh-CN');
  const dualGpus = [
    { index: 0, name: 'NVIDIA GeForce RTX 4090', percent: 45, memoryUsedBytes: 10e9, memoryTotalBytes: 24e9, source: 'nvidia-smi' as const },
    { index: 1, name: 'AMD Radeon RX 7900 XTX', percent: 25, memoryUsedBytes: 8e9, memoryTotalBytes: 24e9, source: 'rocm-smi' as const },
  ];

  const multiHtml = renderToStaticMarkup(
    React.createElement(HostCardMetrics, { sample: makeSample(dualGpus), metrics: TELEMETRY_DEFAULT_METRICS }),
  );
  assert.deepEqual(extractSlotOrder(multiHtml), ['cpu', 'memory', 'disk', 'network', 'gpu']);
  assert.match(multiHtml, /nodes-clean-metric--gpu-multi-wide/);
  assert.match(multiHtml, /nodes-clean-gpu-stack--grid/);
  assert.match(multiHtml, /data-gpu-layout="grid"/);

  const singleHtml = renderToStaticMarkup(
    React.createElement(HostCardMetrics, { sample: makeSample([dualGpus[0]!]), metrics: TELEMETRY_DEFAULT_METRICS }),
  );
  assert.deepEqual(extractSlotOrder(singleHtml), ['cpu', 'memory', 'disk', 'network', 'gpu']);

  const noneHtml = renderToStaticMarkup(
    React.createElement(HostCardMetrics, { sample: makeSample([]), metrics: TELEMETRY_DEFAULT_METRICS }),
  );
  assert.deepEqual(extractSlotOrder(noneHtml), ['cpu', 'memory', 'disk', 'network', 'gpu']);

  const withSwapHtml = renderToStaticMarkup(
    React.createElement(HostCardMetrics, {
      sample: makeSample([]),
      metrics: { ...TELEMETRY_DEFAULT_METRICS, swapUptime: true },
    }),
  );
  assert.deepEqual(extractSlotOrder(withSwapHtml), ['cpu', 'memory', 'disk', 'network', 'gpu']);
  assert.ok(withSwapHtml.indexOf('data-metric-slot="gpu"') < withSwapHtml.indexOf('data-metric-tile="swap-uptime"'));
});

test('60-nodes-clean.css and 87-telemetry-5slot.css satisfy 2x3 grid rules and hygiene limits', () => {
  for (const rel of ['src/styles/components/60-nodes-clean.css', 'src/styles/components/87-telemetry-5slot.css']) {
    const css = fs.readFileSync(path.join(WEB_ROOT, rel), 'utf8');
    const lines = css.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must be <= 650 lines (got ${lines})`);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${rel}: hex literal found`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, `${rel}: rgb/hsl literal found`);
    assert.equal(/backdrop-filter/i.test(css), false, `${rel}: backdrop-filter found`);
    assert.equal(/\/\*[\s\S]*?#\d+[\s\S]*?\*\//.test(css), false, `${rel}: #123 issue comment found`);
  }

  const nodesClean = fs.readFileSync(path.join(WEB_ROOT, 'src/styles/components/60-nodes-clean.css'), 'utf8');
  assert.match(nodesClean, /\.nodes-clean-metrics\s+\.nodes-clean-metric--network\s*\{\s*grid-column:\s*auto;\s*\}/);
  assert.doesNotMatch(nodesClean, /grid-column:\s*span\s+2/);

  const telemetryCss = fs.readFileSync(path.join(WEB_ROOT, 'src/styles/components/87-telemetry-5slot.css'), 'utf8');
  assert.match(
    telemetryCss,
    /\.nodes-clean-metrics\s+\[data-metric-slot="gpu"\],\s*\.nodes-clean-metrics\s+\.nodes-clean-metric--gpu-multi-wide\s*\{\s*grid-column:\s*1\s*\/\s*-1;\s*height:\s*auto;\s*\}/,
  );
  assert.match(telemetryCss, /\.nodes-clean-metrics\s+\[data-metric-tile="swap-uptime"\]\s*\{\s*grid-column:\s*1\s*\/\s*-1;\s*\}/);
});

test('PlanSettingsBar and PlanView wire detectedGithubRepo, auto-enable, optimistic switch, and dirty save-before-reload', () => {
  setLocale('zh-CN');
  const project: LogicalProject = { id: 'p1', name: 'Demo', workspaces: [] };
  const settingsHtml = renderToStaticMarkup(
    React.createElement(PlanSettingsBar, {
      projects: [project],
      projectId: 'p1',
      onSelectProject: () => {},
      config: {
        userId: 'u1', projectId: 'p1', mode: 'github', mdRoot: '.sovrel', roadmapPath: 'docs/roadmap.md',
        githubRepo: null, githubProjectNumber: null, syncGitHubBoard: false,
        branchTemplate: 'feat/{id}', worktreeRoot: null, createdAt: 1, updatedAt: 1,
      },
      capabilities: null,
      detectedGithubRepo: 'acme/detected-repo',
      onConfigSaved: () => {},
      onReload: () => {},
    }),
  );
  assert.match(settingsHtml, /placeholder="acme\/detected-repo"/);

  const planSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/views/plan/PlanView.tsx'), 'utf8');
  assert.ok(planSrc.split(/\r?\n/).length <= 800, 'PlanView.tsx must be <= 800 lines');
  assert.match(planSrc, /entry\.pmConfigured === false/);
  assert.match(planSrc, /entry\.detectedGithubRepo/);
  assert.match(planSrc, /!entry\.hasSovrelDocs/);
  assert.match(planSrc, /detectedGithubRepo=/);
  assert.match(planSrc, /if \(enabled && targetProjectId !== projectId\) setProjectId\(targetProjectId\)/);

  const barSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/views/plan/PlanSettingsBar.tsx'), 'utf8');
  assert.match(barSrc, /if \(nextMode === 'github'\)/);
  assert.match(barSrc, /setSyncGitHubBoard\(true\)/);
  assert.match(barSrc, /if \(isDirty\)/);
});
