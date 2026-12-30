import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { AgySwarmSnapshot, ProviderAccountsSnapshot, TaskWorkspace } from '../src/lib/api';
import { deriveSwarmBannerState } from '../src/lib/agySwarmModel';
import { resolveContextCapacity } from '../src/lib/cliModelCatalog';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const { SwarmStatusBanner } = await import('../src/components/swarm/SwarmStatusBanner');
const { TurnFooterBar } = await import('../src/components/transcript/TurnFooterBar');
const { ComposerContextIndicator } = await import('../src/components/ComposerContextIndicator');
const { ComposerEffortChip, ComposerModelEffortTrigger } = await import(
  '../src/components/ComposerModelEffortPopover'
);
const { TaskWorkspaceList } = await import('../src/views/workspace/TaskWorkspaceList');
const { RailQuotaFooter, buildRailQuotaPills } = await import(
  '../src/components/rail/RailQuotaFooter'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

function read(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

const sampleLiveSnapshot: AgySwarmSnapshot = {
  conversationId: 'conv-646',
  summary: {
    hasSwarm: true,
    title: 'Active Swarm',
    activeCount: 1,
    waitingCount: 0,
    stoppedCount: 0,
    killedCount: 0,
    totalMembers: 2,
    boardHeadSeq: 9,
    planDone: 1,
    planTotal: 3,
    updatedAt: 1_700_000_000_000,
  },
  members: [
    {
      name: 'coordinator',
      role: 'coordinator',
      state: 'waiting',
      model: null,
      workspaceMode: 'inherit',
      briefPreview: null,
      lastSeq: 8,
      lastActiveAt: 1_700_000_000_000,
    },
    {
      name: 'worker-a',
      role: 'worker',
      state: 'working',
      model: 'gemini-3-pro',
      workspaceMode: 'share',
      briefPreview: 'Implement feature',
      lastSeq: 9,
      lastActiveAt: 1_700_000_000_000,
    },
  ],
  plan: null,
  board: { headSeq: 9, sinceSeq: 0, hasMore: false, messages: [] },
  truncated: false,
  collectedAt: 1_700_000_000_000,
};

test('#646: SwarmStatusBanner shows ONLY when live AND active/waiting subagent exists', () => {
  setLocale('zh-CN');
  const liveWithWorker = deriveSwarmBannerState({
    snapshot: sampleLiveSnapshot,
    summary: sampleLiveSnapshot.summary,
    sessionStatus: 'running',
  });
  assert.equal(liveWithWorker.visible, true);

  const liveNoActive: AgySwarmSnapshot = {
    ...sampleLiveSnapshot,
    summary: { ...sampleLiveSnapshot.summary, activeCount: 0, waitingCount: 0, stoppedCount: 2 },
    members: sampleLiveSnapshot.members.map((m) => ({ ...m, state: 'stopped' as const })),
  };
  assert.equal(
    deriveSwarmBannerState({
      snapshot: liveNoActive,
      summary: liveNoActive.summary,
      sessionStatus: 'running',
    }).visible,
    false,
  );
  assert.equal(
    renderToStaticMarkup(
      createElement(SwarmStatusBanner, {
        snapshot: liveNoActive,
        summary: liveNoActive.summary,
        sessionStatus: 'running',
        onOpenInspector: () => {},
      }),
    ),
    '',
  );

  for (const status of ['idle', 'error', 'unknown', undefined] as const) {
    assert.equal(
      deriveSwarmBannerState({
        snapshot: sampleLiveSnapshot,
        summary: sampleLiveSnapshot.summary,
        sessionStatus: status,
      }).visible,
      false,
    );
    assert.equal(
      renderToStaticMarkup(
        createElement(SwarmStatusBanner, {
          snapshot: sampleLiveSnapshot,
          summary: sampleLiveSnapshot.summary,
          sessionStatus: status,
          onOpenInspector: () => {},
        }),
      ),
      '',
    );
  }
});

test('#647: TurnFooterBar places step metrics LEFT of timestamp with no duplicates and ConsoleMain drops ConsoleUsageBar', () => {
  setLocale('zh-CN');
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-647',
      status: 'completed',
      startedAt: 1_800_000_000_000,
      completedAt: 1_800_000_043_000,
      durationMs: 43_000,
      outputDurationMs: 8_000,
      inputTokens: 5_000,
      cachedInputTokens: 4_500,
      cacheHitRate: 90,
      outputTokens: 320,
      tokensPerSecond: 40,
      items: [{ id: 'a1', type: 'agentMessage', text: 'Done.', raw: { model: 'gemini-3-pro' } }],
    },
  ]);
  const turn = store.getStructure()[0]!;
  const html = renderToStaticMarkup(
    createElement(TurnFooterBar, {
      sessionId: 'agy:1',
      turn,
      store,
      fallbackUsage: {
        used: 999_000,
        size: 1_000_000,
        cost: null,
        steps: 700,
        updatedAt: 1,
        cachedInputTokens: 999_000,
        cacheHitRate: 100,
        lastOutputTokens: 9_999,
        tokensPerSecond: 120,
      },
    }),
  );
  const metricsIdx = html.indexOf('data-turn-step-metrics="turn-647"');
  const timeIdx = html.indexOf('<time');
  assert.ok(metricsIdx > -1 && timeIdx > metricsIdx, 'step metrics must render LEFT of timestamp');
  assert.match(html, /5K \/ 320 tok/);
  assert.match(html, /缓存 90%/);
  assert.match(html, /8\.0s/);
  assert.match(html, /40\.0 tok\/s/);
  assert.doesNotMatch(html, /9,999/);
  assert.doesNotMatch(html, /100%/);
  assert.equal((html.match(/data-turn-duration=/g) ?? []).length, 1);
  assert.equal((html.match(/data-turn-cache-rate=/g) ?? []).length, 1);

  const consoleMain = read('web/src/views/console/ConsoleMain.tsx');
  assert.doesNotMatch(consoleMain, /ConsoleUsageBar|checkpoints\.action\.open|CheckpointDrawer/);
  assert.match(consoleMain, /acpConfigOptions/);
});

test('#648: codeblock button/shortcut removed and ComposerContextIndicator uses usedPct thresholds', () => {
  const composer = read('web/src/components/Composer.tsx');
  const mdTools = read('web/src/components/composer/ComposerMarkdownTools.tsx');
  assert.doesNotMatch(composer, /ComposerCodeBlockButton/);
  assert.doesNotMatch(mdTools, /ComposerCodeBlockButton|applyCodeBlockFormat|lower === 'c'/);

  assert.equal(resolveContextCapacity({ used: 750, size: 1000 }).tone, 'normal');
  assert.equal(resolveContextCapacity({ used: 760, size: 1000 }).tone, 'warn');
  assert.equal(resolveContextCapacity({ used: 900, size: 1000 }).tone, 'warn');
  assert.equal(resolveContextCapacity({ used: 910, size: 1000 }).tone, 'danger');

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(ComposerContextIndicator, { usage: { used: 810_000, size: 1_000_000 } }),
  );
  assert.match(zhHtml, /data-context-used-pct="81"/);
  assert.doesNotMatch(zhHtml, /data-context-available-pct/);
  assert.match(zhHtml, /81% · 810K/);
  assert.match(zhHtml, /is-warn/);
  assert.match(zhHtml, /已用上下文/);

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(ComposerContextIndicator, { usage: { used: 920_000, size: 1_000_000 } }),
  );
  assert.match(enHtml, /data-context-used-pct="92"/);
  assert.match(enHtml, /92% · 920K/);
  assert.match(enHtml, /is-danger/);
  assert.match(enHtml, /Used context/);
});

test('#656: theme.css defines --fw-body: 330, --fw-ui-strong: 450, MiSans VF font stack and converges heavy weights', () => {
  const theme = read('web/src/styles/theme.css');
  assert.match(
    theme,
    /--ui-font:\s*"MiSans VF",\s*"MiSans",\s*"Noto Sans SC",\s*"HarmonyOS Sans SC"/,
  );
  assert.match(theme, /--fw-body:\s*330;/);
  assert.match(theme, /--fw-ui-strong:\s*450;/);
  assert.match(theme, /body\s*\{[^}]*font-weight:\s*var\(--fw-body\);/);

  for (const rel of [
    'web/src/styles/components/04-rail-tree.css',
    'web/src/styles/components/05-transcript.css',
    'web/src/styles/components/10-markdown.css',
  ]) {
    const css = read(rel);
    assert.doesNotMatch(css, /font-weight:\s*(?:600|650)\b/, `${rel} must converge 600/650 weights`);
    assert.match(css, /var\(--fw-ui-strong\)/, `${rel} must use --fw-ui-strong`);
  }
});

test('#657: standalone effort chip, dynamic --chat-track-max-width, 2-line task-ws, and RailQuotaFooter', () => {
  setLocale('en-US');
  const modelHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortTrigger, {
      provider: 'agy',
      displayModel: 'Orchestrator (Neon)',
      displayEffort: 'high',
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(modelHtml, /Orchestrator \(Neon\)/);
  assert.match(modelHtml, /composer-model-effort__sep/);
  assert.match(modelHtml, /data-testid="composer-model-effort-level"[^>]*>High/);

  const defaultEffortHtml = renderToStaticMarkup(
    createElement(ComposerEffortChip, {
      effort: '',
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(defaultEffortHtml, /data-testid="composer-effort-trigger"/);
  assert.match(defaultEffortHtml, /data-effort-value="default"/);
  assert.match(defaultEffortHtml, />default</i);

  const highEffortHtml = renderToStaticMarkup(
    createElement(ComposerEffortChip, {
      effort: 'high',
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(highEffortHtml, /data-effort-value="high"/);
  assert.match(highEffortHtml, /High/);

  const theme = read('web/src/styles/theme.css');
  assert.match(theme, /--chat-track-max-width:\s*clamp\(880px,\s*68vw,\s*1280px\);/);
  for (const rel of [
    'web/src/styles/components/23-polish.css',
    'web/src/styles/components/43-sidebar-chat-layout.css',
    'web/src/styles/components/29-visual-polish.css',
    'web/src/styles/components/15-agy-swarm.css',
  ]) {
    assert.match(read(rel), /var\(--chat-track-max-width/, `${rel} must apply --chat-track-max-width`);
  }

  // 2-line task workspace when bound, 1-line when unbound
  const baseTw: TaskWorkspace = {
    id: 'tw-1',
    hostId: 'h1',
    projectCwd: 'C:/Projects/demo',
    title: 'Main Task',
    worktreePath: 'C:/Projects/worktrees/demo-wt',
    branchName: 'feat/typography',
    tags: [],
    archived: false,
    sessions: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const unboundTw: TaskWorkspace = {
    ...baseTw,
    id: 'tw-2',
    title: 'Plain Task',
    worktreePath: null,
    branchName: null,
  };
  const listHtml = renderToStaticMarkup(
    createElement(TaskWorkspaceList, {
      listKey: 'l1',
      items: [baseTw, unboundTw],
      selectedWorkspaceKey: null,
    }),
  );
  assert.match(listHtml, /data-task-ws-meta="tw-1"/);
  assert.match(listHtml, /feat\/typography/);
  assert.match(listHtml, /worktrees\/demo-wt/);
  assert.doesNotMatch(listHtml, /data-task-ws-meta="tw-2"/);

  // RailQuotaFooter hides when empty and formats compact pills when populated
  assert.equal(renderToStaticMarkup(createElement(RailQuotaFooter, { autoLoad: false })), '');

  const fakeAccounts = {
    agy: {
      available: true,
      currentAccountId: 'a1',
      activeDrift: false,
      authEmail: 'dev@example.com',
      accounts: [
        {
          id: 'a1',
          email: 'dev@example.com',
          name: 'Dev',
          isActive: true,
          activeDrift: false,
          tokenSynced: true,
          subscriptionTier: null,
          subscriptionTierManual: false,
          subscriptionTierAuto: null,
          isForbidden: false,
          forbiddenReason: null,
          disabled: false,
          lastUsedAt: null,
          quotaUpdatedAt: null,
          expiryTimestamp: null,
          minRemainingPercent: 4,
          quotaGroups: [
            {
              groupKey: 'gemini',
              displayName: 'Gemini',
              minRemainingPercent: 4,
              buckets: [
                { bucketId: 'b1', window: 'Weekly', remainingPercent: 4, resetsAt: null, observedAt: 1 },
                { bucketId: 'b2', window: '5h', remainingPercent: 12, resetsAt: null, observedAt: 1 },
              ],
            },
          ],
        },
      ],
    },
    codex: { currentPresent: false, activeAccountId: null, accounts: [] },
    autoSwitch: {
      config: {
        enabled: false,
        thresholdPercent: 10,
        watchGroups: [],
        normalIntervalSec: 300,
        lowIntervalSec: 60,
        criticalIntervalSec: 30,
        restartOnlyRunning: false,
        webhookConfigured: false,
        updatedAt: 1,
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
  } as unknown as ProviderAccountsSnapshot;

  const pills = buildRailQuotaPills(fakeAccounts);
  assert.equal(pills.length, 2);
  assert.equal(pills[0]!.label, '4% Gemini wk');
  assert.equal(pills[0]!.tone, 'danger');
  assert.equal(pills[1]!.label, '12% Gemini 5h');
  assert.equal(pills[1]!.tone, 'warn');

  const quotaHtml = renderToStaticMarkup(
    createElement(RailQuotaFooter, { autoLoad: false, initialPills: pills }),
  );
  assert.match(quotaHtml, /data-testid="rail-quota-footer"/);
  assert.match(quotaHtml, /4% Gemini wk/);
  assert.match(quotaHtml, /12% Gemini 5h/);
  assert.match(quotaHtml, /is-danger/);
  assert.match(quotaHtml, /is-warn/);

  // Relay fallback uses monitors + snapshots
  const relayPills = buildRailQuotaPills(null, {
    monitors: [
      {
        id: 'm1',
        name: 'MyRelay',
        adapter: 'newapi',
        baseUrl: 'https://relay.example.com',
        refreshIntervalSec: 60,
        enabled: true,
        secretConfigured: true,
        maskedSecret: '***',
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    snapshots: [
      {
        configId: 'm1',
        status: 'ok',
        account: 'dev',
        currency: 'USD',
        remaining: 20,
        used: 80,
        limit: 100,
        resetAt: null,
        sampledAt: 1,
        stale: false,
        errorCode: null,
        error: null,
      },
    ],
  });
  assert.equal(relayPills.length, 1);
  assert.equal(relayPills[0]!.label, '20% MyRelay');
  assert.equal(relayPills[0]!.tone, 'warn');

  // New CSS file registered in both components.css and components-core.css with zero literal colors
  assert.match(read('web/src/styles/components.css'), /92-rail-quota-footer\.css/);
  assert.match(read('web/src/styles/components-core.css'), /92-rail-quota-footer\.css/);
  const quotaCss = loadCss('components/92-rail-quota-footer.css');
  assert.doesNotMatch(quotaCss, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
});
