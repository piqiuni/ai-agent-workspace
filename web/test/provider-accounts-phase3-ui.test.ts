import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import '../src/i18n/providerDiscoveryCatalogs';
import type {
  ProviderAccountsSnapshot,
  RelayStationSummary,
} from '../src/lib/api';
import type {
  CliWritebackBackupMeta,
  CliWritebackPreviewResponse,
  NewApiOverviewResponse,
  NewApiPricingResponse,
  NewApiTokensResponse,
} from '../src/lib/api/providerAccounts';

Object.assign(globalThis, { React });
const { NewApiStationPanel } = await import('../src/views/accounts/NewApiStationPanel');
const { CliWritebackDrawer } = await import('../src/views/accounts/CliWritebackDrawer');
const { ProviderAccountsPanel } = await import('../src/views/accounts/ProviderAccountsPanel');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(testDir, '../src/styles');

const secretToken = 'sk-never-render-this-plaintext-9988';

const sampleStation: RelayStationSummary = {
  id: 'relay-newapi-1',
  name: 'NewAPI Hub',
  baseUrl: 'https://hub.example.com',
  codexUrl: 'https://hub.example.com/v1',
  claudeUrl: 'https://hub.example.com',
  agyUrl: 'https://hub.example.com',
  maskedApiKey: 'sk-...9988',
  defaultModel: 'gpt-5-codex',
  wireApi: 'responses',
  claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
  targets: ['codex', 'claude-code', 'agy'],
  appliedTargets: [],
  discoveredModels: ['gpt-5-codex'],
  lastTestedAt: null,
  lastTestOk: null,
  lastTestError: null,
  syncedModelGateway: false,
  syncedRelayQuota: false,
  kind: 'relay',
  adapter: 'newapi',
  networkClass: 'public-https',
  scopes: ['cli', 'chat'],
  credentialRevision: 2,
  encryptedAtRest: true,
  managementConfigured: true,
  managementUserId: '42',
  maskedManagementToken: '...4444',
  managementCredentialRevision: 1,
  boundNewApiToken: { tokenId: '11', name: 'Work Key', group: 'vip', boundAt: 1_795_000_000_000 },
  importSource: null,
  createdAt: 1_795_000_000_000,
  updatedAt: 1_795_000_000_000,
};

const sampleOverview: NewApiOverviewResponse = {
  ok: true,
  credentialTier: 'management',
  remainingQuotaUnits: 1_000_000,
  usedQuotaUnits: 250_000,
  unlimitedQuota: false,
  quotaPerUnit: 500_000,
  unitAssumption: 'default_500000',
  remainingUsd: 2,
  usedUsd: 0.5,
  group: 'vip',
  username: 'owner',
  requestCount: 12,
  errorCode: null,
  error: null,
  fetchedAt: 1_795_000_000_000,
};

const sampleWafOverview: NewApiOverviewResponse = {
  ok: false,
  credentialTier: 'token_fallback',
  remainingQuotaUnits: null,
  usedQuotaUnits: null,
  unlimitedQuota: false,
  quotaPerUnit: null,
  unitAssumption: null,
  remainingUsd: null,
  usedUsd: null,
  group: null,
  username: null,
  requestCount: null,
  errorCode: 'waf_blocked',
  error: 'Blocked by WAF',
  fetchedAt: 1_795_000_000_000,
};

const samplePricing: NewApiPricingResponse = {
  ok: true,
  models: [
    {
      modelName: 'gpt-5-codex',
      quotaType: 0,
      modelRatio: 1.5,
      completionRatio: 4,
      modelPrice: 0,
      enableGroups: ['default', 'vip'],
      supportedEndpointTypes: ['openai'],
    },
  ],
  groupRatios: { default: 1, vip: 0.8 },
  usableGroups: { default: 'Default', vip: 'VIP' },
  errorCode: null,
  error: null,
  fetchedAt: 1_795_000_000_000,
};

const sampleTokens: NewApiTokensResponse = {
  ok: true,
  page: 0,
  size: 100,
  total: 2,
  tokens: [
    {
      id: '11',
      name: 'Work Key',
      status: 1,
      maskedKey: 'sk-...7777',
      keyAvailable: true,
      remainQuotaUnits: 500_000,
      usedQuotaUnits: 10_000,
      unlimitedQuota: false,
      group: 'vip',
      expiredTime: null,
      createdTime: null,
      modelLimitsEnabled: false,
    },
    {
      id: '12',
      name: 'Masked Upstream',
      status: 1,
      maskedKey: '****',
      keyAvailable: false,
      remainQuotaUnits: null,
      usedQuotaUnits: null,
      unlimitedQuota: false,
      group: 'default',
      expiredTime: null,
      createdTime: null,
      modelLimitsEnabled: false,
    },
  ],
  errorCode: null,
  error: null,
  fetchedAt: 1_795_000_000_000,
};

const samplePreview: CliWritebackPreviewResponse = {
  stationId: sampleStation.id,
  stationName: sampleStation.name,
  targets: ['codex', 'claude-code'],
  warnings: ['codex_oauth_will_be_replaced'],
  expectedDigests: { 'codex-auth': 'aaa', 'codex-config': 'bbb', 'claude-settings': 'missing' },
  files: [
    {
      fileKey: 'codex-auth',
      target: 'codex',
      label: '~/.codex/auth.json',
      existed: true,
      changed: true,
      sha256Before: 'aaa',
      diffLines: ['-{ "tokens": { "access_token": "<redacted>" } }', '+{ "OPENAI_API_KEY": "sk-...9988" }'],
      truncated: false,
    },
    {
      fileKey: 'claude-settings',
      target: 'claude-code',
      label: '~/.claude/settings.json',
      existed: false,
      changed: true,
      sha256Before: 'missing',
      diffLines: ['+  "ANTHROPIC_BASE_URL": "https://hub.example.com"'],
      truncated: false,
    },
  ],
};

const sampleBackups: CliWritebackBackupMeta[] = [
  {
    backupId: 'wb-1795000000000-abcdef01',
    stationId: sampleStation.id,
    stationName: sampleStation.name,
    targets: ['codex'],
    createdAt: 1_795_000_000_000,
    files: [{ fileKey: 'codex-auth', label: '~/.codex/auth.json', existed: true, sizeBytes: 120 }],
  },
];

function sampleSnapshot(): ProviderAccountsSnapshot {
  return {
    agy: { available: true, currentAccountId: null, activeDrift: false, authEmail: null, accounts: [] },
    codex: { currentPresent: false, activeAccountId: null, accounts: [] },
    claude: { currentPresent: false, activeAccountId: null, accounts: [] },
    relays: [sampleStation],
    agyRelay: {
      enabled: false,
      stationId: null,
      label: null,
      baseUrl: null,
      defaultModel: null,
      maskedApiKey: null,
      updatedAt: null,
    },
    autoSwitch: {
      config: {
        enabled: false,
        thresholdPercent: 15,
        watchGroups: ['gemini'],
        normalIntervalSec: 300,
        lowIntervalSec: 60,
        criticalIntervalSec: 20,
        restartOnlyRunning: true,
        webhookConfigured: false,
        updatedAt: 1_795_000_000_000,
      },
      status: {
        running: false,
        currentTier: 'stopped',
        nextIntervalSec: 300,
        lastCheckAt: null,
        lastSwitchAt: null,
        lastError: null,
        logs: [],
      },
    },
  };
}

for (const locale of ['zh-CN', 'en-US'] as const) {
  test(`NewApiStationPanel renders bilingual overview, pricing, masked tokens, and WAF banner in ${locale}`, () => {
    setLocale(locale);
    const html = renderToStaticMarkup(
      createElement(NewApiStationPanel, {
        station: sampleStation,
        busy: false,
        initialExpanded: true,
        initialPricingExpanded: true,
        overview: sampleOverview,
        pricing: samplePricing,
        tokens: sampleTokens,
        onSaveManagement: () => {},
        onRefresh: () => {},
        onLoadPricing: () => {},
        onBindToken: () => {},
      }),
    );
    assert.doesNotMatch(html, /⟦/);
    assert.ok(!html.includes(secretToken));
    assert.match(html, /data-newapi-panel="relay-newapi-1"/);
    assert.match(html, /data-newapi-tier="management"/);
    assert.match(html, /data-newapi-pricing-table="relay-newapi-1"/);
    assert.match(html, /data-newapi-tokens-table="relay-newapi-1"/);
    assert.match(html, /sk-\.\.\.7777/);
    assert.match(html, /data-newapi-bind-btn="11"/);
    assert.match(html, /data-newapi-sibling-btn="11"/);
    assert.match(html, /data-newapi-writecli-btn="11"/);
    assert.doesNotMatch(html, /data-newapi-bind-btn="12"/);

    const wafHtml = renderToStaticMarkup(
      createElement(NewApiStationPanel, {
        station: sampleStation,
        busy: false,
        initialExpanded: true,
        overview: sampleWafOverview,
        onSaveManagement: () => {},
        onRefresh: () => {},
        onLoadPricing: () => {},
        onBindToken: () => {},
      }),
    );
    assert.doesNotMatch(wafHtml, /⟦/);
    assert.match(wafHtml, /data-newapi-overview-error="waf_blocked"/);
    assert.match(wafHtml, /data-newapi-tier="token_fallback"/);
    assert.doesNotMatch(wafHtml, /\$0\.0000/);
  });

  test(`CliWritebackDrawer renders redacted diffs, OAuth warning, backups, loopback & conflict errors in ${locale}`, () => {
    setLocale(locale);
    const html = renderToStaticMarkup(
      createElement(CliWritebackDrawer, {
        station: sampleStation,
        busy: false,
        preview: samplePreview,
        backups: sampleBackups,
        onClose: () => {},
        onPreview: () => {},
        onApply: () => {},
        onRefreshBackups: () => {},
        onRollback: () => {},
      }),
    );
    assert.doesNotMatch(html, /⟦/);
    assert.ok(!html.includes(secretToken));
    assert.match(html, /data-testid="cli-writeback-drawer"/);
    assert.match(html, /data-testid="cli-writeback-token-banner"/);
    assert.match(html, /data-testid="cli-writeback-oauth-warning"/);
    assert.match(html, /data-writeback-diff-file="codex-auth"/);
    assert.match(html, /data-writeback-diff-file="claude-settings"/);
    assert.match(html, /data-writeback-backup-id="wb-1795000000000-abcdef01"/);
    assert.match(html, /data-testid="cli-writeback-confirm-apply"/);
    assert.match(html, /data-testid="cli-writeback-confirm-rollback"/);

    const loopbackHtml = renderToStaticMarkup(
      createElement(CliWritebackDrawer, {
        station: sampleStation,
        busy: false,
        errorCode: 'loopback_required',
        onClose: () => {},
        onPreview: () => {},
        onApply: () => {},
        onRefreshBackups: () => {},
        onRollback: () => {},
      }),
    );
    assert.doesNotMatch(loopbackHtml, /⟦/);
    assert.match(loopbackHtml, /data-testid="cli-writeback-loopback-error"/);

    const conflictHtml = renderToStaticMarkup(
      createElement(CliWritebackDrawer, {
        station: sampleStation,
        busy: false,
        errorCode: 'cli_writeback_revision_conflict',
        onClose: () => {},
        onPreview: () => {},
        onApply: () => {},
        onRefreshBackups: () => {},
        onRollback: () => {},
      }),
    );
    assert.doesNotMatch(conflictHtml, /⟦/);
    assert.match(conflictHtml, /data-testid="cli-writeback-conflict-error"/);
  });

  test(`ProviderAccountsPanel preserves exact 5 tabs and surfaces Phase 3 actions in ${locale}`, () => {
    setLocale(locale);
    const html = renderToStaticMarkup(
      createElement(ProviderAccountsPanel, { initialSnapshot: sampleSnapshot() }),
    );
    assert.doesNotMatch(html, /⟦/);
    const renderedTabs = Array.from(
      html.matchAll(/data-accounts-tab="([^"]+)"/g),
      (match) => match[1],
    );
    assert.deepEqual(renderedTabs, ['all', 'relays', 'agy', 'codex', 'claude']);
    assert.match(html, /data-testid="relay-stations-section"/);
    assert.match(html, /data-newapi-toggle="relay-newapi-1"/);
    assert.match(html, /data-relay-writeback-btn="relay-newapi-1"/);
  });
}

test('#578-p3 62-provider-accounts.css remains token-only with zero backdrop-filter', () => {
  const themeRaw = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const definedVars = new Set(Array.from(themeRaw.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  const raw = fs.readFileSync(path.join(stylesDir, 'components/62-provider-accounts.css'), 'utf8');
  assert.doesNotMatch(raw, /#[0-9a-f]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/i, 'no literal colors');
  assert.doesNotMatch(raw, /backdrop-filter/i, 'no backdrop-filter');
  const usedVars = Array.from(raw.matchAll(/var\(\s*(--[a-z0-9-]+)/gi), (m) => m[1]);
  assert.deepEqual(
    usedVars.filter((v) => !definedVars.has(v)),
    [],
    'all vars in 62-provider-accounts.css must exist in theme.css',
  );
});
