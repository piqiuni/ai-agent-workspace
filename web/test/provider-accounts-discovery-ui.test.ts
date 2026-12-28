import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import '../src/i18n/providerDiscoveryCatalogs';
import type { LocalCliCandidateDto, ProviderAccountsSnapshot } from '../src/lib/api';

Object.assign(globalThis, { React });
const { LocalCliDiscoveryCard } = await import('../src/views/accounts/LocalCliDiscoveryCard');
const { RelayStationsSection } = await import('../src/views/accounts/RelayStationsSection');
const { ProviderAccountsPanel } = await import('../src/views/accounts/ProviderAccountsPanel');

const sampleCandidates: LocalCliCandidateDto[] = [
  {
    candidateId: 'cli-ready',
    sourceType: 'codex-config',
    configOriginLabel: '~/.codex/config.toml',
    label: 'Ready Relay',
    kind: 'relay',
    baseUrl: 'https://ready.example.com',
    networkClass: 'public-https',
    wireApi: 'responses',
    claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
    defaultModel: 'gpt-5-codex',
    targets: ['codex'],
    maskedKeyHint: 'sk-...1111',
    importable: true,
    nonImportableReason: null,
    alreadyImportedStationId: null,
    keyDriftedFromImported: false,
  },
  {
    candidateId: 'cli-oauth',
    sourceType: 'claude-oauth',
    configOriginLabel: '~/.claude/.credentials.json',
    label: 'Claude Code OAuth',
    kind: 'official',
    baseUrl: null,
    networkClass: null,
    wireApi: 'responses',
    claudeAuthField: 'ANTHROPIC_AUTH_TOKEN',
    defaultModel: null,
    targets: ['claude-code'],
    maskedKeyHint: null,
    importable: false,
    nonImportableReason: 'oauth_cli_only',
    alreadyImportedStationId: null,
    keyDriftedFromImported: false,
  },
  {
    candidateId: 'cli-drifted',
    sourceType: 'claude-settings',
    configOriginLabel: '~/.claude/settings.json',
    label: 'Drifted Claude Relay',
    kind: 'relay',
    baseUrl: 'https://drifted.example.com',
    networkClass: 'public-https',
    wireApi: 'responses',
    claudeAuthField: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-5',
    targets: ['claude-code'],
    maskedKeyHint: 'sk-...9999',
    importable: true,
    nonImportableReason: null,
    alreadyImportedStationId: 'relay-drifted',
    keyDriftedFromImported: true,
  },
];

function sampleSnapshot(): ProviderAccountsSnapshot {
  return {
    agy: { available: true, currentAccountId: null, activeDrift: false, authEmail: null, accounts: [] },
    codex: { currentPresent: false, activeAccountId: null, accounts: [] },
    claude: { currentPresent: false, activeAccountId: null, accounts: [] },
    relays: [
      {
        id: 'relay-drifted',
        name: 'Drifted Claude Relay',
        baseUrl: 'https://drifted.example.com',
        codexUrl: 'https://drifted.example.com/v1',
        claudeUrl: 'https://drifted.example.com',
        agyUrl: 'https://drifted.example.com',
        maskedApiKey: 'sk-...9999',
        defaultModel: 'claude-sonnet-4-5',
        wireApi: 'responses',
        claudeAuthField: 'ANTHROPIC_API_KEY',
        targets: ['claude-code'],
        appliedTargets: [],
        discoveredModels: [],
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
        importSource: {
          sourceType: 'claude-settings',
          originLabel: '~/.claude/settings.json',
          candidateId: 'cli-drifted',
          importedAt: Date.now() - 5_000,
          lastSyncedAt: Date.now() - 1_000,
        },
        createdAt: Date.now() - 5_000,
        updatedAt: Date.now() - 1_000,
      },
    ],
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
        updatedAt: Date.now(),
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
  test(`LocalCliDiscoveryCard renders candidate states & loopback error in ${locale}`, () => {
    setLocale(locale);
    const html = renderToStaticMarkup(
      createElement(LocalCliDiscoveryCard, {
        candidates: sampleCandidates,
        scanning: false,
        busy: false,
        errorCode: null,
        errorMessage: null,
        onScan: () => {},
        onImport: () => {},
        onResync: () => {},
      }),
    );
    assert.doesNotMatch(html, /⟦/);
    assert.match(html, /data-testid="local-cli-discovery-card"/);
    assert.match(html, /data-cli-candidate-state="ready"/);
    assert.match(html, /data-cli-candidate-state="oauth_cli_only"/);
    assert.match(html, /data-cli-candidate-state="drifted"/);
    assert.match(html, /data-cli-import-btn="cli-ready"/);
    assert.match(html, /disabled=""[^>]*data-cli-import-btn="cli-oauth"/);
    assert.match(html, /data-cli-resync-btn="relay-drifted"/);

    const loopbackHtml = renderToStaticMarkup(
      createElement(LocalCliDiscoveryCard, {
        candidates: null,
        scanning: false,
        busy: false,
        errorCode: 'loopback_required',
        errorMessage: 'denied',
        onScan: () => {},
        onImport: () => {},
        onResync: () => {},
      }),
    );
    assert.doesNotMatch(loopbackHtml, /⟦/);
    assert.match(loopbackHtml, /data-testid="local-cli-loopback-error"/);
  });

  test(`RelayStationsSection & ProviderAccountsPanel preserve 5 tabs and show unified badges in ${locale}`, () => {
    setLocale(locale);
    const snap = sampleSnapshot();
    const html = renderToStaticMarkup(
      createElement(ProviderAccountsPanel, { initialSnapshot: snap }),
    );
    assert.doesNotMatch(html, /⟦/);
    const renderedTabs = Array.from(
      html.matchAll(/data-accounts-tab="([^"]+)"/g),
      (match) => match[1],
    );
    assert.deepEqual(renderedTabs, ['all', 'relays', 'agy', 'codex', 'claude']);
    assert.match(html, /data-testid="relay-stations-section"/);
    assert.match(html, /data-testid="local-cli-discovery-card"/);
    assert.match(html, /data-relay-kind-badge="relay"/);
    assert.match(html, /data-relay-adapter-badge="newapi"/);
    assert.match(html, /data-relay-encrypted-badge="true"/);
    assert.match(html, /data-relay-import-source="~\/\.claude\/settings\.json"/);
    assert.match(html, /data-relay-resync-btn="relay-drifted"/);
    assert.match(html, /data-testid="relay-kind-select"/);
    assert.match(html, /data-testid="relay-adapter-select"/);
    assert.match(html, /data-testid="relay-scopes-checks"/);

    const sectionHtml = renderToStaticMarkup(
      createElement(RelayStationsSection, {
        stations: snap.relays ?? [],
        agyRelay: snap.agyRelay!,
        busy: false,
        onCreate: () => {},
        onUpdate: () => {},
        onDelete: () => {},
        onApply: () => {},
        onDiscoverModels: () => {},
        onDisableAgyRelay: () => {},
      }),
    );
    assert.doesNotMatch(sectionHtml, /⟦/);
    assert.match(sectionHtml, /data-relay-resync-btn="relay-drifted"/);
  });
}
