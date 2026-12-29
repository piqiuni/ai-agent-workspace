import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, tNow } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import { buildRailQuotaPills } from '../src/components/rail/RailQuotaFooter';
import { ComposerContextIndicator } from '../src/components/ComposerContextIndicator';
import { AgentSpeedPanel } from '../src/views/usage/AgentSpeedPanel';
import { BudgetStatusCard } from '../src/views/usage/QuotaBudgetCard';
import { RecapEmptyCard } from '../src/views/recap/RecapEmptyCard';
import { todayDateKeyUtc } from '../src/views/recap/rollupPeriodUtils';
import { buildHeatmapGrid } from '../src/components/ActivityHeatmap';
import { NodesPairingTransportTabs } from '../src/views/nodes/NodesPairingTransportTabs';
import { describeRemoteEntryView } from '../src/lib/remoteEntry';
import type { ProviderAccountsSnapshot, RemoteEntryDescriptor } from '../src/lib/api';

Object.assign(globalThis, { React });

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

test('v0.1.83: RailQuotaFooter prefers live usage.quotas over stale providerAccounts snapshots', () => {
  const staleAccounts = {
    agy: {
      available: true,
      currentAccountId: 'a1',
      activeDrift: false,
      authEmail: 'dev@example.com',
      accounts: [
        {
          id: 'a1',
          email: 'dev@example.com',
          isActive: true,
          quotaGroups: [
            {
              groupKey: 'claude',
              displayName: 'Claude/GPT',
              buckets: [{ bucketId: 'w', window: 'Weekly', remainingPercent: 100, resetsAt: null }],
            },
          ],
        },
      ],
    },
    codex: { currentPresent: false, activeAccountId: null, accounts: [] },
    claude: { currentPresent: false, activeAccountId: null, accounts: [] },
    relays: [],
  } as unknown as ProviderAccountsSnapshot;

  const liveUsage = {
    quotas: [
      {
        source: 'native-rate-limit' as const,
        hostId: 'win',
        hostName: 'win',
        provider: 'agy' as const,
        limitId: 'agy-gemini',
        limitName: 'Gemini',
        planType: 'PRO',
        primary: null,
        secondary: null,
        buckets: [
          {
            bucketId: 'gemini-wk',
            label: 'Weekly',
            windowMinutes: 10080,
            usedPercent: 17,
            remainingPercent: 83,
            resetsAt: Date.now() + 86_400_000,
          },
        ],
        credits: null,
        spendControlReached: null,
        sampledAt: Date.now(),
      },
      {
        source: 'native-rate-limit' as const,
        hostId: 'win',
        hostName: 'win',
        provider: 'agy' as const,
        limitId: 'agy-claude-gpt',
        limitName: 'Claude and GPT',
        planType: 'PRO',
        primary: null,
        secondary: null,
        buckets: [
          {
            bucketId: 'claude-wk',
            label: 'Weekly',
            windowMinutes: 10080,
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: Date.now() + 86_400_000,
          },
        ],
        credits: null,
        spendControlReached: null,
        sampledAt: Date.now(),
      },
    ],
  };

  const pills = buildRailQuotaPills(staleAccounts, null, liveUsage);
  assert.equal(pills.length, 2);
  assert.equal(pills[0]?.label, '83% Gemini wk');
  assert.equal(pills[0]?.tone, 'normal');
  assert.equal(pills[1]?.label, '0% Claude/GPT wk');
  assert.equal(pills[1]?.tone, 'danger');
});

test('v0.1.83: ComposerContextIndicator renders muted em-dash when telemetryUnavailable and no usage', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(ComposerContextIndicator, { usage: null, telemetryUnavailable: true }),
  );
  assert.match(html, /data-context-unavailable="true"/);
  assert.match(html, /data-context-tone="unavailable"/);
  assert.match(html, />—</);
  assert.doesNotMatch(html, /0% · 0/);

  const draftHtml = renderToStaticMarkup(
    createElement(ComposerContextIndicator, { usage: null, telemetryUnavailable: false }),
  );
  assert.doesNotMatch(draftHtml, /data-context-unavailable="true"/);
  assert.match(draftHtml, /0% · 0/);
});

test('v0.1.83: AgentSpeedPanel uses smooth cubic SVG paths instead of bar rects', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(AgentSpeedPanel, {
      autoLoad: false,
      initialSpeed: {
        sampledAt: Date.now(),
        concurrency: 2,
        outputTps: 120,
        totalTps: 180,
        peakTps: 240,
        avgTps: 100,
        tokens60s: 6000,
        ttftMs: 420,
        slowdownDetected: false,
        byHost: [],
        activeSessions: [],
        sparkline: Array.from({ length: 12 }, (_, i) => ({
          ts: i * 5000,
          tps: i % 2 === 0 ? 40 : 120,
          tokens: 500,
          concurrency: 2,
        })),
      } as never,
    }),
  );
  assert.match(html, /class="agent-speed-spark__area"/);
  assert.match(html, /class="agent-speed-spark__line"/);
  assert.doesNotMatch(html, /agent-speed-spark__bar/);
});

test('v0.1.83: BudgetStatusCard does not duplicate provider name beside badge', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(BudgetStatusCard, {
      budget: {
        source: 'user-budget',
        scope: 'codex',
        month: '2026-12',
        monthUtc: '2026-12',
        billingMode: 'api',
        monthlyUsdLimit: null,
        monthlyTokenLimit: null,
        warnThresholdPercent: 80,
        usedUsd: 12.5,
        remainingUsd: null,
        usdUsedPercent: null,
        usedTokens: 1000,
        remainingTokens: null,
        tokenUsedPercent: null,
        status: 'unconfigured',
      },
      onConfigure: () => {},
    }),
  );
  assert.match(html, />Codex<\/span><span>月度预算<\/span>/);
  assert.doesNotMatch(html, /Codex 月度预算/);
});

test('v0.1.83: RecapEmptyCard removes duplicate switcher and todayDateKeyUtc uses local calendar date', () => {
  setLocale('zh-CN');
  const now = new Date();
  const expectedLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  assert.equal(todayDateKeyUtc(), expectedLocal);

  const html = renderToStaticMarkup(
    createElement(RecapEmptyCard, {
      settings: {
        scope: { kind: 'all' },
        timeZone: 'Asia/Shanghai',
        cutoverHour: 0,
        executorKind: 'cli-agent',
        cliHostId: null,
        cliProvider: 'codex',
        cliModel: null,
        cliEffort: null,
        promptTemplate: '',
        timeoutMs: 120_000,
      } as never,
      emptyStateBody: 'body',
      hostCount: 2,
      hostId: null,
      hostName: null,
      providerCapabilities: [],
      generating: false,
      switchingProvider: false,
      generateLabel: '生成日报',
      onSwitchProvider: () => {},
      onGenerate: () => {},
    }),
  );
  assert.doesNotMatch(html, /recap-empty-provider-switcher/);
  assert.match(html, /Asia\/Shanghai/);
});

test('v0.1.83: ActivityHeatmap suppresses adjacent colliding month labels', () => {
  const { columns } = buildHeatmapGrid([], { endDateKey: '2026-12-30', weeks: 26 });
  const labeledIndices = columns
    .map((col, idx) => (col.monthLabel ? idx : -1))
    .filter((idx) => idx >= 0);
  for (let i = 1; i < labeledIndices.length; i += 1) {
    assert.ok(labeledIndices[i]! - labeledIndices[i - 1]! >= 2, `adjacent labels collided: ${labeledIndices}`);
  }
});

test('v0.1.83: NodesPairingTransportTabs defaults to suggestedLanOrigin and warns on loopback', () => {
  setLocale('zh-CN');
  const entryWithLan = {
    revision: 'remote-entry-v2',
    readOnly: true,
    gateway: { host: '127.0.0.1', port: 8060, exposure: 'loopback', suggestedLanOrigin: 'http://192.168.1.50:8060' },
    boundary: { deploymentMode: 'loopback', bindMode: 'loopback', scheme: 'http', forwardedProto: null, trustedProxies: false, csrfEnforced: false, cspSet: false, secureCookie: false },
    entrypoints: { browser: 'same_spa', mobile: 'responsive_same_spa' },
    session: { cookieName: 'ch_session', httpOnly: true, sameSite: 'lax', secure: false, ttlSeconds: 3600 },
    headers: { referrerPolicy: 'no-referrer', frameOptions: 'SAMEORIGIN', contentTypeOptions: 'nosniff' },
    csrf: { status: 'not_enforced', detail: '' },
    csp: { status: 'not_set', detail: '' },
    relay: { status: 'not_configured', detail: '' },
    warnings: [
      'The session cookie is not marked Secure; HTTPS termination in front of the Gateway does not change this attribute.',
    ],
  } as RemoteEntryDescriptor;

  const lanHtml = renderToStaticMarkup(
    createElement(NodesPairingTransportTabs, {
      hosts: [],
      pairing: null,
      remoteEntry: entryWithLan,
      pairingCode: null,
      pairingScope: [],
      pairingBusy: false,
      onToggleScope: () => {},
      onSelectAllScope: () => {},
      onCreateIntent: () => {},
      onCancelIntent: () => {},
    }),
  );
  assert.match(lanHtml, /value="http:\/\/192\.168\.1\.50:8060"/);
  assert.doesNotMatch(lanHtml, /nodes-pairing-loopback-warn/);

  const loopbackHtml = renderToStaticMarkup(
    createElement(NodesPairingTransportTabs, {
      hosts: [],
      pairing: null,
      remoteEntry: { ...entryWithLan, gateway: { ...entryWithLan.gateway, suggestedLanOrigin: null } },
      pairingCode: null,
      pairingScope: [],
      pairingBusy: false,
      onToggleScope: () => {},
      onSelectAllScope: () => {},
      onCreateIntent: () => {},
      onCancelIntent: () => {},
    }),
  );
  assert.match(loopbackHtml, /nodes-pairing-loopback-warn/);

  const view = describeRemoteEntryView(entryWithLan, tNow);
  assert.match(view.warnings[0]!, /会话 Cookie 未标记 Secure/);
});

test('v0.1.83: TaskWorkspaceList short path shows basename and settings CSS guards wrap/width', () => {
  const twSrc = fs.readFileSync(path.join(repoRoot, 'web/src/views/workspace/TaskWorkspaceList.tsx'), 'utf8');
  assert.match(twSrc, /return `…\/\$\{parts\.at\(-1\)\}`/);
  const settingsShell = fs.readFileSync(path.join(repoRoot, 'web/src/styles/components/09-settings-shell.css'), 'utf8');
  assert.match(settingsShell, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s*minmax\(0,\s*1fr\)\s*96px\s*auto;/);
  assert.match(settingsShell, /white-space:\s*nowrap;/);
  const pairingCss = fs.readFileSync(path.join(repoRoot, 'web/src/styles/components/12b-settings-pairing.css'), 'utf8');
  assert.match(pairingCss, /width:\s*152px;/);
});
