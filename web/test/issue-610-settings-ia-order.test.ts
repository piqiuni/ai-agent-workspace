import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { setLocale } from '../src/i18n/store';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  ACTIVITY_ORDER_STORAGE_KEY,
  DEFAULT_PINNED_ACTIVITY_IDS,
} from '../src/lib/pluginPrefs';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const {
  ActivityMorePopover,
  computeActivityMoreDropOrder,
  computeActivityMoreStepOrder,
} = await import('../src/views/shell/ActivityMorePopover');
const { formatActivityShortcut } = await import('../src/views/shell/ActivityBar');
const {
  BUILT_IN_ACTIVITIES,
  partitionActivitiesByPinned,
} = await import('../src/views/shell/activityRegistry');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { SettingsQuickPopover } = await import('../src/views/shell/SettingsQuickPopover');
const { RemoteAgentsDisclosure } = await import('../src/views/settings/RemoteAgentsDisclosure');
const { OrchestrateView } = await import('../src/views/orchestrate/OrchestrateView');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function makeHostsSnapshot(agentCount = 0): SettingsPanelSnapshot {
  const agents = Array.from({ length: agentCount }, (_, idx) => ({
    id: `agent-${idx + 1}`,
    name: `Relay Agent ${idx + 1}`,
    hosts: 2,
    online: true,
    lastSeenAt: Date.now() - 10_000,
  }));
  return {
    user: { id: 'u1', username: 'admin', role: 'admin' },
    hosts: [],
    displayHosts: [],
    hostCounts: { online: 0, offline: 0, disabled: 0 },
    logicalProjects: [],
    telemetry: {},
    probes: {},
    samplingResources: false,
    probeBusyId: null,
    busy: false,
    providerAuth: null,
    providerAuthBusy: false,
    providerAuthBusyTarget: null,
    providerAuthFeedback: '',
    providerAuthError: '',
    agents,
    agentName: '',
    agentToken: null,
    copied: false,
    revokeAgentFor: null,
  } as unknown as SettingsPanelSnapshot;
}

const noopActions = new Proxy(
  {},
  { get: () => () => undefined },
) as unknown as SettingsPanelActions;

test('Issue 610 (#7): ActivityMorePopover renders draggable rows and keyboard-accessible Move Up/Down buttons', () => {
  setLocale('en-US');
  const { pinned, overflow } = partitionActivitiesByPinned(
    BUILT_IN_ACTIVITIES,
    DEFAULT_PINNED_ACTIVITY_IDS,
    'sessions',
  );
  const pinnedIds = pinned.map((item) => item.id);
  const overflowIds = overflow.map((item) => item.id);

  // Pure step helper moves items within pinned or overflow independently.
  const movedPinned = computeActivityMoreStepOrder(
    pinnedIds,
    overflowIds,
    'workspaces',
    'up',
    true,
  );
  assert.deepEqual(movedPinned.slice(0, 4), ['workspaces', 'sessions', 'plan', 'models']);

  const movedOverflow = computeActivityMoreStepOrder(
    pinnedIds,
    overflowIds,
    'nodes',
    'up',
    false,
  );
  assert.deepEqual(movedOverflow.slice(4, 6), ['nodes', 'orchestrate']);

  // Pure drop helper handles both same-section and cross-section drags.
  const sameSectionDrop = computeActivityMoreDropOrder(
    pinnedIds,
    overflowIds,
    'models',
    'sessions',
    true,
    true,
  );
  assert.ok(sameSectionDrop);
  assert.equal(sameSectionDrop.toggledPin, false);
  assert.deepEqual(sameSectionDrop.orderedIds.slice(0, 4), [
    'models',
    'sessions',
    'workspaces',
    'plan',
  ]);

  const crossSectionDrop = computeActivityMoreDropOrder(
    pinnedIds,
    overflowIds,
    'orchestrate',
    'plan',
    false,
    true,
  );
  assert.ok(crossSectionDrop);
  assert.equal(crossSectionDrop.toggledPin, true);
  assert.deepEqual(crossSectionDrop.orderedIds.slice(0, 5), [
    'sessions',
    'workspaces',
    'orchestrate',
    'plan',
    'models',
  ]);

  // Static markup exposes draggable rows, drag handles, disabled boundary arrows, and reorder hint.
  const html = renderToStaticMarkup(
    createElement(ActivityMorePopover, {
      pinned,
      overflow,
      activeActivity: 'sessions',
      formatShortcut: formatActivityShortcut,
      onSelectActivity: () => {},
      onTogglePin: () => {},
      onReorderActivities: () => {},
      onClose: () => {},
    }),
  );
  assert.match(html, /data-testid="activity-more-reorder-hint"/);
  assert.match(html, /draggable="true"/);
  assert.match(html, /data-activity-move-up="sessions"[^>]*disabled/);
  assert.match(html, /data-activity-move-down="models"[^>]*disabled/);
  assert.match(html, /data-activity-move-up="orchestrate"[^>]*disabled/);
  assert.match(html, /data-activity-move-down="image-studio"[^>]*disabled/);
});

test('Issue 610 (#19): Voice & Input is decoupled from Appearance & Interface into its own top-level group', () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  setLocale('en-US');

  const renderDrawer = (initialGroup: 'general' | 'voice') =>
    renderToStaticMarkup(
      createElement(SettingsDrawer, {
        user: { id: 'u1', username: 'dev', role: 'admin' },
        hosts: [],
        logicalProjects: [],
        onLogicalProjectsChange: () => {},
        onSetHostEnabled: async () => {
          throw new Error('unused');
        },
        onAddHost: () => {},
        onImportSshConfig: () => {},
        onEditHost: () => {},
        onClose: () => {},
        onAttentionMutedChange: () => {},
        onSignedOut: () => {},
        onNewSession: () => {},
        onDelegateTask: () => {},
        initialGroup,
      }),
    );

  const appearanceHtml = renderDrawer('general');
  assert.match(appearanceHtml, /Appearance &amp; Interface/);
  assert.match(appearanceHtml, /data-settings-section="preferences"/);
  assert.doesNotMatch(appearanceHtml, /data-settings-section="voice-input"/);
  assert.doesNotMatch(appearanceHtml, /data-settings-section="voice-duplex"/);

  const voiceHtml = renderDrawer('voice');
  assert.match(voiceHtml, /id="settings-group-voice"[^>]*aria-selected="true"/);
  assert.match(voiceHtml, /Voice &amp; Input/);
  assert.match(voiceHtml, /data-settings-section="voice-input"/);
  assert.match(voiceHtml, /data-settings-section="voice-duplex"/);
  assert.doesNotMatch(voiceHtml, /data-settings-section="preferences"/);
});

test('Issue 610 (#4): Remote Agent Daemon collapses by default, omits standalone 0 badge, and explains intranet/NAT use clearly', () => {
  setLocale('en-US');
  const enEmpty = renderToStaticMarkup(
    createElement(RemoteAgentsDisclosure, {
      snapshot: makeHostsSnapshot(0),
      actions: noopActions,
    }),
  );
  assert.match(enEmpty, /data-agents-collapsed="true"/);
  assert.match(enEmpty, /Advanced: Reverse proxy for machines without SSH \/ intranet/);
  assert.match(enEmpty, /local &amp; SSH users can safely ignore/i);
  assert.doesNotMatch(enEmpty, /data-testid="agents-count-badge"/);
  assert.doesNotMatch(enEmpty, /class="settings-section-count">0</);

  setLocale('zh-CN');
  const zhEmpty = renderToStaticMarkup(
    createElement(RemoteAgentsDisclosure, {
      snapshot: makeHostsSnapshot(0),
      actions: noopActions,
    }),
  );
  assert.match(zhEmpty, /data-agents-collapsed="true"/);
  assert.match(zhEmpty, /高级：无 SSH \/ 内网穿透反向代理/);
  assert.match(zhEmpty, /本机\/SSH 可忽略/);
  assert.doesNotMatch(zhEmpty, /data-testid="agents-count-badge"/);

  // When agents exist, disclosure expands and displays the real count badge.
  const zhNonEmpty = renderToStaticMarkup(
    createElement(RemoteAgentsDisclosure, {
      snapshot: makeHostsSnapshot(2),
      actions: noopActions,
    }),
  );
  assert.match(zhNonEmpty, /data-agents-collapsed="false"/);
  assert.match(zhNonEmpty, /data-testid="agents-count-badge">2</);
  assert.match(zhNonEmpty, /Relay Agent 1/);
  setLocale('en-US');
});

test('Issue 610 (#5, Refs #578): Sovrel Account & Sign-in and AI Models & CLI Accounts are clearly disambiguated across Settings and Quick Popover', () => {
  configureDesktopBridge(createBrowserDesktopBridge());

  for (const locale of ['en-US', 'zh-CN'] as const) {
    setLocale(locale);
    const drawerAccountHtml = renderToStaticMarkup(
      createElement(SettingsDrawer, {
        user: { id: 'u1', username: 'dev', role: 'admin' },
        hosts: [],
        logicalProjects: [],
        onLogicalProjectsChange: () => {},
        onSetHostEnabled: async () => {
          throw new Error('unused');
        },
        onAddHost: () => {},
        onImportSshConfig: () => {},
        onEditHost: () => {},
        onClose: () => {},
        onAttentionMutedChange: () => {},
        onSignedOut: () => {},
        onNewSession: () => {},
        onDelegateTask: () => {},
        initialGroup: 'account',
      }),
    );
    const popoverHtml = renderToStaticMarkup(
      createElement(SettingsQuickPopover, {
        versionLabel: '0.1.76',
        onOpenSettings: () => {},
        onClose: () => {},
      }),
    );

    if (locale === 'en-US') {
      assert.match(drawerAccountHtml, /Sovrel Account &amp; Sign-in/);
      assert.match(drawerAccountHtml, /Local account, password, GitHub sign-in &amp; device sessions/);
      assert.match(drawerAccountHtml, /AI Models &amp; CLI Accounts/);
      assert.match(drawerAccountHtml, /Codex, AGY, Claude CLI &amp; API accounts/);
      assert.match(popoverHtml, /AI Models &amp; CLI Accounts/);
      assert.match(popoverHtml, /Sovrel Account &amp; Sign-in/);
    } else {
      assert.match(drawerAccountHtml, /Sovrel 账号与登录/);
      assert.match(drawerAccountHtml, /本机账号、密码、GitHub 登录与设备会话/);
      assert.match(drawerAccountHtml, /AI 模型与 CLI 账号/);
      assert.match(drawerAccountHtml, /Codex、AGY、Claude 与服务商账号/);
      assert.match(popoverHtml, /AI 模型与 CLI 账号/);
      assert.match(popoverHtml, /Sovrel 账号与登录/);
    }
  }
  setLocale('en-US');
});

test('Issue 610 (#18): Orchestrate stays in More overflow by default and renders guidance banner + starter templates bilingually', () => {
  assert.equal(DEFAULT_PINNED_ACTIVITY_IDS.includes('orchestrate'), false);

  for (const locale of ['en-US', 'zh-CN'] as const) {
    setLocale(locale);
    const html = renderToStaticMarkup(
      createElement(OrchestrateView, {
        hosts: [],
        onOpenSession: () => {},
        onOpenTasks: () => {},
        onOpenInbox: () => {},
        onOpenDelegationCompose: () => {},
        onOpenDelegationReview: () => {},
        onOpenWorkerInspector: () => {},
        onOpenSettings: () => {},
        onOpenChatDelegation: () => {},
        autoLoad: false,
      }),
    );
    assert.match(html, /data-testid="orchestrate-guidance-banner"/);
    assert.match(html, /data-testid="orchestrate-starter-templates"/);
    assert.match(html, /data-orchestrate-starter="cross-host-health"/);
    assert.match(html, /data-orchestrate-starter="batch-pr-audit"/);
    assert.match(html, /data-orchestrate-starter="interactive-chat"/);
    if (locale === 'en-US') {
      assert.match(html, /When to use Orchestrate vs\. Chat Swarm/);
      assert.match(html, /Cross-Host Health Check/);
      assert.match(html, /Batch PR Audit/);
      assert.match(html, /Interactive Chat Delegation/);
    } else {
      assert.match(html, /适用场景：编排中心 vs 对话内协作/);
      assert.match(html, /跨主机健康巡检/);
      assert.match(html, /批量 PR 风险审查/);
      assert.match(html, /对话内快速委派/);
    }
  }
  setLocale('en-US');
});

test('Issue 610 CSS hygiene: 87-settings-ia-orchestrate.css uses theme vars only and zero literal colors', () => {
  const componentsCss = fs.readFileSync(path.join(stylesDir, 'components.css'), 'utf8');
  assert.match(componentsCss, /87-settings-ia-orchestrate\.css/);

  const css = fs.readFileSync(
    path.join(stylesDir, 'components/87-settings-ia-orchestrate.css'),
    'utf8',
  );
  assert.ok(css.split(/\r?\n/).length <= 800);
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.doesNotMatch(css, /\bhsla?\s*\(/i);
  assert.doesNotMatch(css, /backdrop-filter\s*:\s*blur/i);
  assert.doesNotMatch(css, /transition\s*:[^;]*(?:color|background-color)/i);

  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );
  const usedVars = [
    ...new Set([...css.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'all vars in 87-settings-ia-orchestrate.css must exist in theme.css');
});

test('Issue 610 interactive Playwright: ActivityMorePopover reorder persists and syncs ActivityBar + Alt+1..9, and Orchestrate starters prefill/jump', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
      headless: true,
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for Issue 610 interactive test');
    return;
  }

  const entrySource = `
    import React, { useState } from 'react';
    import { createRoot } from 'react-dom/client';
    import { setLocale } from './web/src/i18n/store';
    import { initTheme } from './web/src/lib/prefs';
    import { ActivityBar } from './web/src/views/shell/ActivityBar';
    import { useActivityRegistry } from './web/src/views/shell/activityRegistry';
    import { OrchestrateView } from './web/src/views/orchestrate/OrchestrateView';

    setLocale('en-US');
    initTheme();
    const events = [];
    window.__events = events;

    function Fixture() {
      const activities = useActivityRegistry();
      const [active, setActive] = useState('sessions');
      return React.createElement('div', { style: { display: 'flex', height: '100vh', width: '100vw' } },
        React.createElement(ActivityBar, {
          activities,
          activeActivity: active,
          onSelectActivity: (id) => {
            setActive(id);
            events.push('select:' + id);
          },
          attentionCount: 0,
          inboxLabel: 'Approval inbox',
          onOpenInbox: () => {},
          onOpenSettings: () => {},
        }),
        React.createElement('main', { style: { flex: 1, overflow: 'auto', padding: '16px' } },
          React.createElement(OrchestrateView, {
            hosts: [],
            onOpenSession: () => {},
            onOpenTasks: () => {},
            onOpenInbox: () => {},
            onOpenDelegationCompose: (preset) => events.push('compose:' + (preset ? preset.id : 'blank')),
            onOpenDelegationReview: () => {},
            onOpenWorkerInspector: () => {},
            onOpenSettings: () => {},
            onOpenChatDelegation: () => events.push('jump:chat'),
            autoLoad: false,
          }),
        ),
      );
    }

    createRoot(document.getElementById('root')).render(React.createElement(Fixture));
  `;

  try {
    const bundle = await build({
      stdin: {
        contents: entrySource,
        resolveDir: path.resolve(here, '../..'),
        loader: 'tsx',
        sourcefile: 'issue-610-fixture.tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      loader: { '.css': 'empty' },
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = loadCss('theme.css', 'components.css');
    const js = bundle.outputFiles[0]!.text;

    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
    await page.route('http://127.0.0.1/issue-610-fixture', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`,
      });
    });
    await page.goto('http://127.0.0.1/issue-610-fixture');
    await page.addScriptTag({ content: js });

    // Initial bar order: sessions (Alt+1), workspaces (Alt+2), plan (Alt+3), models (Alt+4).
    const readBarOrder = () =>
      page.locator('.activity-bar__nav [data-activity-id]').evaluateAll((els) =>
        els.map((el) => ({
          id: el.getAttribute('data-activity-id'),
          shortcut: el.getAttribute('data-shortcut'),
        })),
      );

    assert.deepEqual(await readBarOrder(), [
      { id: 'sessions', shortcut: 'Alt+1' },
      { id: 'workspaces', shortcut: 'Alt+2' },
      { id: 'plan', shortcut: 'Alt+3' },
      { id: 'models', shortcut: 'Alt+4' },
    ]);

    // Open More popover and move "workspaces" up above "sessions".
    await page.getByTestId('activity-bar-more').click();
    await page.getByTestId('activity-more-popover').waitFor({ state: 'visible' });
    await page.locator('[data-activity-move-up="workspaces"]').click();

    assert.deepEqual(await readBarOrder(), [
      { id: 'workspaces', shortcut: 'Alt+1' },
      { id: 'sessions', shortcut: 'Alt+2' },
      { id: 'plan', shortcut: 'Alt+3' },
      { id: 'models', shortcut: 'Alt+4' },
    ]);

    // Persisted order in localStorage starts with workspaces then sessions.
    const savedRaw = await page.evaluate((k) => localStorage.getItem(k), ACTIVITY_ORDER_STORAGE_KEY);
    assert.ok(savedRaw);
    const savedOrder = JSON.parse(savedRaw) as string[];
    assert.equal(savedOrder[0], 'workspaces');
    assert.equal(savedOrder[1], 'sessions');

    // Close popover and press Alt+1 -> must select 'workspaces' now!
    await page.keyboard.press('Escape');
    await page.getByTestId('activity-more-popover').waitFor({ state: 'hidden' });
    await page.keyboard.press('Alt+1');

    // Click Orchestrate starter templates and chat jump button.
    await page.locator('[data-orchestrate-starter-action="cross-host-health"]').click();
    await page.locator('[data-orchestrate-starter-action="batch-pr-audit"]').click();
    await page.locator('[data-orchestrate-starter-action="interactive-chat"]').click();

    const events = await page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    assert.deepEqual(events, [
      'select:workspaces',
      'compose:starter-cross-host-health',
      'compose:starter-batch-pr-audit',
      'jump:chat',
    ]);

    await page.close();
  } finally {
    await browser.close();
  }
});
