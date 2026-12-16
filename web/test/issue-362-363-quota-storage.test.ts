import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';

Object.assign(globalThis, { React });

const { RelayQuotaSettings } = await import(
  '../src/views/usage/RelayQuotaSettings'
);
const { UsageSettingsPanel } = await import(
  '../src/views/usage/UsageSettingsPanel'
);
const { DeviceStoragePanel } = await import(
  '../src/views/settings/DeviceStoragePanel'
);
const {
  normalizeUsageSpeedPanel,
  saveUsageSpeedPrefs,
  loadUsageSpeedPrefs,
} = await import('../src/lib/usageSpeedPrefs');

const relayFixture = {
  monitors: [
    {
      id: 'relay-fixture',
      name: 'Primary relay',
      adapter: 'sub2api' as const,
      baseUrl: 'https://relay.example.com/balance',
      refreshIntervalSec: 300,
      enabled: true,
      secretConfigured: true,
      maskedSecret: '••••1234',
      createdAt: 1,
      updatedAt: 2,
    },
  ],
  snapshots: [
    {
      configId: 'relay-fixture',
      status: 'ok' as const,
      account: 'primary',
      currency: 'USD',
      remaining: 42.5,
      used: 7.5,
      limit: 50,
      resetAt: 1_800_000_000_000,
      sampledAt: Date.now() - 60_000,
      stale: false,
      errorCode: null,
      error: null,
    },
  ],
};

test('Relay quota settings render masked keys, Sub2API status, and bilingual errors without echoing the key', () => {
  setLocale('en-US');
  const en = renderToStaticMarkup(
    createElement(RelayQuotaSettings, {
      initialData: relayFixture,
      autoLoad: false,
    }),
  );
  assert.match(en, /data-testid="relay-quota-settings"/);
  assert.match(en, /Primary relay/);
  assert.match(en, /••••1234/);
  assert.match(en, /Healthy/);
  assert.match(en, /Sampled/);
  assert.match(en, /42\.50/);
  assert.match(en, /aria-label="Refresh balance"/);
  assert.equal(en.includes('secret-fixture-key'), false);

  setLocale('zh-CN');
  const zh = renderToStaticMarkup(
    createElement(RelayQuotaSettings, {
      initialData: relayFixture,
      autoLoad: false,
    }),
  );
  assert.match(zh, /中转站账户额度/);
  assert.match(zh, /正常/);
  assert.match(zh, /剩余额度/);
});

test('Relay quota settings expose no-key, stale, timeout, TLS, and unexpected JSON states honestly', () => {
  setLocale('en-US');
  const states = [
    ['no_key', 'Key required'],
    ['invalid_json', 'Unexpected JSON'],
    ['timeout', 'Timeout'],
    ['tls_error', 'TLS error'],
    ['http_error', 'HTTP error'],
    ['unknown', 'Unknown'],
  ] as const;
  for (const [status, label] of states) {
    const data = {
      monitors: relayFixture.monitors,
      snapshots: [
        {
          ...relayFixture.snapshots[0],
          status,
          remaining: null,
          errorCode: status,
          error: status === 'no_key' ? 'No API key is configured' : 'fixture',
        },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(RelayQuotaSettings, {
        initialData: data,
        autoLoad: false,
      }),
    );
    assert.match(html, new RegExp(label));
  }
  const stale = renderToStaticMarkup(
    createElement(RelayQuotaSettings, {
      initialData: {
        ...relayFixture,
        snapshots: [{ ...relayFixture.snapshots[0], stale: true }],
      },
      autoLoad: false,
    }),
  );
  assert.match(stale, /Stale snapshot/);
});

const storageReport = {
  hostId: 'h-1',
  hostName: 'win-box',
  hostKind: 'local' as const,
  scannedAt: Date.now(),
  scanMethod: 'local-fs' as const,
  homeDir: 'C:\\Users\\demo',
  totalBytes: 4096,
  reclaimableBytes: 1024,
  protectedBytes: 3072,
  warnings: [],
  agents: [
    {
      agent: 'codex' as const,
      rootPath: '~/.codex',
      exists: true,
      pathStatus: 'observed' as const,
      observedPaths: ['~/.codex'],
      totalBytes: 4096,
      reclaimableBytes: 1024,
      protectedBytes: 3072,
      fileCount: 4,
      categories: [
        {
          id: 'codex.protected',
          agent: 'codex' as const,
          labelKey: 'settings.storage.cat.codexProtected',
          path: '~/.codex',
          bytes: 3072,
          fileCount: 3,
          cleanable: false,
          protectedReasonKey: 'settings.storage.protectedReason.codex',
        },
      ],
    },
    {
      agent: 'agy' as const,
      rootPath: '~/.gemini/antigravity-cli',
      exists: false,
      pathStatus: 'not_found' as const,
      observedPaths: [],
      totalBytes: 0,
      reclaimableBytes: 0,
      protectedBytes: 0,
      fileCount: 0,
      categories: [],
    },
  ],
};

test('Device storage panel shows observed/not-found path states and the preview-first retention workflow', () => {
  setLocale('en-US');
  const en = renderToStaticMarkup(
    createElement(DeviceStoragePanel, {
      hosts: [{ id: 'h-1', name: 'win-box', kind: 'local', enabled: true }],
      initialReport: storageReport,
      autoLoad: false,
    }),
  );
  assert.match(en, /Path observed/);
  assert.match(en, /Not found/);
  assert.match(en, /Provider History Retention Policy/);
  assert.match(en, /Scan &amp; preview/);
  assert.match(en, /Active or recently modified sessions are held back/);

  setLocale('zh-CN');
  const zh = renderToStaticMarkup(
    createElement(DeviceStoragePanel, {
      hosts: [{ id: 'h-1', name: 'win-box', kind: 'local', enabled: true }],
      initialReport: storageReport,
      autoLoad: false,
    }),
  );
  assert.match(zh, /路径已探测/);
  assert.match(zh, /路径不存在/);
  assert.match(zh, /Provider 历史保留策略/);
  assert.match(zh, /扫描并预览/);
});

test('Usage settings expose persisted speed panel hosts, metrics, position, and cadence', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(UsageSettingsPanel, {
      initialData: {
        settings: {
          pricingOverrides: {},
          providerModes: {},
          budgets: {
            global: {
              monthlyUsdLimit: null,
              monthlyTokenLimit: null,
              warnThresholdPercent: 80,
            },
            byProvider: {},
          },
          remotePricingUrl: null,
          modelAliases: {},
          speedPanel: {
            enabled: true,
            position: 'usage',
            hostIds: ['h-1'],
            metrics: {
              concurrency: true,
              tps: true,
              peakTps: false,
              tokenRate: true,
              quotaBurn: true,
            },
            refreshSec: 10,
          },
        },
        defaultPricing: [],
        unpricedModels: [],
        updatedAt: 1,
      },
      hosts: [{ id: 'h-1', name: 'box-a' }],
      autoLoad: false,
      onClose: () => {},
    }),
  );
  assert.match(html, /data-testid="usage-speed-config"/);
  assert.match(html, /Live Speed Panel Display/);
  assert.match(html, /box-a/);
  assert.match(html, /Quota burn rate/);
  assert.match(html, /10s/);
  assert.match(html, /Usage page only/);
});

test('Usage speed preferences normalize duplicate hosts and invalid cadence without persisting secrets', () => {
  const normalized = normalizeUsageSpeedPanel({
    enabled: true,
    position: 'pill',
    hostIds: ['h-1', 'h-1', '', 'h-2'],
    metrics: { tps: false },
    refreshSec: 999,
  });
  assert.deepEqual(normalized.hostIds, ['h-1', 'h-2']);
  assert.equal(normalized.refreshSec, 3);
  assert.equal(normalized.metrics.tps, false);
  assert.equal(normalized.metrics.concurrency, true);

  const saved = saveUsageSpeedPrefs(normalized);
  assert.equal(saved.position, 'pill');
  assert.deepEqual(loadUsageSpeedPrefs().hostIds, ['h-1', 'h-2']);
  assert.equal(JSON.stringify(saved).includes('secret'), false);
});
