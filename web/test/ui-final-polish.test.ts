import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import type { ApprovalInboxItem } from '../src/lib/approvalInbox';
import type { RailProps } from '../src/components/Rail';
import { showHeaderSettings } from '../src/lib/settingsEntry';
import { loadCss } from './cssStyles';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { Rail } = await import('../src/components/Rail');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');
const { ActivityBar } = await import('../src/views/shell/ActivityBar');
const { GlobalTopBar } = await import('../src/views/shell/GlobalTopBar');
const { MobileTabBar } = await import('../src/views/shell/MobileTabBar');
const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { ApprovalRow } = await import('../src/views/ApprovalInboxDialog');
const { WorkspaceOnboardingCard } = await import(
  '../src/components/WorkspaceOnboardingCard'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.resolve(here, '../../artifacts/ui-final-polish-20261202');
const styles = loadCss(
  'theme.css',
  'components.css',
  'components/30-window-chrome.css',
  'components/31-activity-shell.css',
  'components/32-paseo-nav.css',
  'components/33-split-stage.css',
);

const host = {
  id: 'studio-host',
  name: 'Studio host',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: null,
};

const callbacks = {
  onSearch: () => {},
  onRetrySessions: () => {},
  onArchivedView: () => {},
  onHostFilter: () => {},
  onProviderFilter: () => {},
  onStatusFilter: () => {},
  onProjectFilter: () => {},
  onSelectSession: () => {},
  onToggleArchive: () => {},
  onNewSession: () => {},
  onOpenWorkspace: () => {},
  onAddHost: () => {},
  onEditHost: () => {},
  onOpenSettings: () => {},
};

function railMarkup(drawer = false): string {
  return renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'user-1', username: 'polish', role: 'admin' },
      hosts: [host],
      sessionsByHost: new Map([[host.id, []]]),
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects: [],
      archivedView: false,
      hostFilter: 'all',
      providerFilter: 'all',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      selectedSessionId: null,
      selectedHostId: null,
      unread: new Set(),
      runningStarts: new Map(),
      indexWarning: null,
      drawer,
      ...callbacks,
    } as RailProps),
  );
}

function headerMarkup(showSettings: boolean): string {
  return renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      approvalCount: 3,
      onOpenInbox: () => {},
      inspector: 'changes',
      onInspector: () => {},
      onOpenSettings: () => {},
      showSettings,
    }),
  );
}

function onboardingMarkup(): string {
  return renderToStaticMarkup(
    createElement(WorkspaceOnboardingCard, {
      scopeHostName: host.name,
      hostCount: 1,
      visibleSessionCount: 0,
      cliProbe: { status: 'ready', detail: 'Codex ready on Studio host' },
      onCheckCli: () => {},
      onAddHost: () => {},
      onNewSession: () => {},
    }),
  );
}

function activityBarMarkup(): string {
  return renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 3,
      inboxLabel: 'Approval inbox (3)',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
}

function mobileTabBarMarkup(): string {
  return renderToStaticMarkup(
    createElement(MobileTabBar, {
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 3,
      inboxLabel: 'Approval inbox (3)',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
}

function topBarMarkup(): string {
  return renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: 'Sessions',
      contextLabel: 'Workspace alpha',
      onOpenCommandPalette: () => {},
    }),
  );
}

function desktopMarkup(): string {
  return `
    <title>Sovrel</title>
    <div class="activity-shell" data-active-activity="sessions">
      ${topBarMarkup()}
      <div class="activity-shell__workspace">
        ${activityBarMarkup()}
        <div class="activity-shell__stage">
          <div class="activity-shell__sessions">
            <div class="console" style="--rail-width:272px">
              ${railMarkup()}
              <div class="pane-splitter pane-splitter--rail"></div>
              <main class="workbench">
                ${headerMarkup(false)}
                <div class="workbench-empty">${onboardingMarkup()}</div>
              </main>
            </div>
          </div>
        </div>
      </div>
      ${mobileTabBarMarkup()}
    </div>`;
}

function settingsMarkup(): string {
  return renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'user-1', username: 'polish', role: 'admin' },
      hosts: [host],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => host,
      onAddHost: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
    }),
  );
}

test('the shipped UI keeps one Settings entry and no duplicate approval icon', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for the UI final-polish fixture');
    return;
  }

  try {
    assert.deepEqual(
      [
        showHeaderSettings({ compactHeader: false, drawerOpen: false, railCollapsed: false }),
        showHeaderSettings({ compactHeader: false, drawerOpen: false, railCollapsed: true }),
        showHeaderSettings({ compactHeader: true, drawerOpen: false, railCollapsed: false }),
        showHeaderSettings({ compactHeader: true, drawerOpen: true, railCollapsed: false }),
      ],
      [false, true, true, false],
      'the Header Settings fallback may appear only when the rail cannot own it',
    );
    fs.mkdirSync(artifacts, { recursive: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

    await page.setContent(`<style>${styles}</style>${desktopMarkup()}`);
    assert.equal(await page.title(), 'Sovrel');
    assert.equal(
      await page.locator('.rail-top [title^="Approval inbox"]').count(),
      0,
      'the desktop rail must not duplicate the approval entry',
    );
    assert.equal(
      await page.locator('.workspace-header [title="Settings"]').count(),
      0,
      'the desktop Header must not duplicate Settings',
    );
    assert.equal(
      await page.locator('.workspace-header [title^="Approval inbox"]').count(),
      0,
      'the desktop Header must not duplicate Approval inbox',
    );
    assert.equal(
      await page.locator('.activity-bar [title="Settings"]').count(),
      1,
      'Settings belongs to the desktop Activity Bar footer',
    );
    assert.equal(
      await page.locator('.activity-bar [aria-label^="Approval inbox"]:visible').count(),
      1,
      'the Activity Bar owns the visible desktop approval entry',
    );
    assert.equal(
      await page.locator('[aria-label^="Approval inbox"]:visible').count(),
      1,
      'only one Approval inbox entry may be visible on desktop',
    );
    await page.screenshot({ path: path.join(artifacts, 'desktop-1440x900.png') });

    await page.setContent(`<style>${styles}</style>${settingsMarkup()}`);
    const labels = await page.locator('.settings-group-label').evaluateAll((elements) =>
      elements.map((element) => ({
        text: element.textContent ?? '',
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflow: getComputedStyle(element).overflow,
        textOverflow: getComputedStyle(element).textOverflow,
      })),
    );
    assert.deepEqual(
      labels.map((label) => label.text),
      [
        'Hosts & CLIs',
        'AI Models & CLI Accounts',
        'Projects',
        'Git & Worktrees',
        'Device Storage',
        'MCP & Skills',
        'Appearance & Interface',
        'Voice & Input',
        'Shortcuts',
        'Quick Window',
        'Sovrel Account & Sign-in',
        'Diagnostics',
        'Devices & Pairing',
        'Security',
      ],
    );
    for (const label of labels) {
      assert.ok(
        label.scrollWidth <= label.clientWidth,
        `${label.text} must fit without clipping or an ellipsis`,
      );
      assert.notEqual(label.overflow, 'hidden');
      assert.equal(label.textOverflow, 'clip');
    }
    await page.screenshot({ path: path.join(artifacts, 'settings-1440x900.png') });

    const mobilePage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await mobilePage.setContent(`
      <style>${styles}</style>
      <title>Sovrel</title>
      <div class="activity-shell" data-active-activity="sessions">
        ${topBarMarkup()}
        <div class="activity-shell__workspace">
          ${activityBarMarkup()}
          <div class="activity-shell__stage">
            <div class="activity-shell__sessions">
              <div class="console">
                ${railMarkup()}
                <main class="workbench">
                  ${headerMarkup(true)}
                  <div class="workbench-empty">${onboardingMarkup()}</div>
                </main>
              </div>
            </div>
          </div>
        </div>
        ${mobileTabBarMarkup()}
      </div>`);
    assert.equal(await mobilePage.title(), 'Sovrel');
    assert.equal(
      await mobilePage.locator('.workspace-header [title="Settings"]').count(),
      0,
      'the deduplicated Header omits Settings on mobile in favor of MobileTabBar',
    );
    assert.equal(
      await mobilePage.locator('.mobile-tab-bar [data-mobile-tab="more"]:visible').count(),
      1,
      'the phone bottom tab bar exposes the More drawer trigger for Settings & extra domains',
    );
    assert.equal(
      await mobilePage.locator('[title="Settings"]:visible').count(),
      0,
      'Settings is tucked into MobileMoreSheet on phone until opened',
    );
    assert.equal(
      await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'the 390px shell must not overflow horizontally',
    );
    await mobilePage.screenshot({ path: path.join(artifacts, 'mobile-390x844.png') });
    await mobilePage.close();

    const item: ApprovalInboxItem = {
      key: 'studio-host:15df1c75',
      hostId: '15df1c75-aaaa-bbbb-cccc-ddddeeeeffff',
      hostName: 'Studio host',
      hostStatus: 'online',
      requestId: 'request-1',
      method: 'item/commandExecution/requestApproval',
      kind: 'command',
      threadId: '9a0b1c2d-1111-2222-3333-444455556666',
      summary: 'Run the verification command',
      turnId: 'turn-12345678',
      itemId: 'item-12345678',
      requestedAt: Date.now(),
    };
    await page.setViewportSize({ width: 900, height: 640 });
    await page.setContent(`
      <style>${styles}</style>
      <div class="dialog approval-inbox">
        <header class="dialog-head"><h2>Approval inbox</h2></header>
        <div class="dialog-body">
          <div class="approval-inbox-list approval-inbox-actionable">
            ${renderToStaticMarkup(createElement(ApprovalRow, { item, onOpen: () => {} }))}
          </div>
        </div>
      </div>`);
    assert.equal(await page.locator('.approval-inbox-host').innerText(), 'Studio host');
    assert.match(
      (await page.locator('.approval-inbox-host').getAttribute('title')) ?? '',
      /15df1c75-aaaa-bbbb-cccc-ddddeeeeffff/,
    );
    const visibleText = await page.locator('.approval-inbox-row').innerText();
    assert.doesNotMatch(visibleText, /15df1c75/);
    assert.doesNotMatch(visibleText, /9a0b1c2d/);
    await page.screenshot({ path: path.join(artifacts, 'approval-row-900x640.png') });
  } finally {
    await browser.close();
  }
});

test('Sovrel UI v2 polish CSS keeps zero literals, defined tokens, <=800 lines, and dual-theme surface hierarchy', () => {
  const stylesRoot = path.resolve(here, '../src/styles');
  const themeCss = fs.readFileSync(path.join(stylesRoot, 'theme.css'), 'utf8');
  assert.ok(
    themeCss.split(/\r?\n/).length <= 800,
    'theme.css must remain <= 800 lines',
  );

  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const lightBlock = themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.ok(darkBlock && lightBlock, 'theme.css must define both dark and light token blocks');

  const extractDefs = (block: string) =>
    new Set([...block.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
  const tokenVal = (block: string, name: string) =>
    block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim() ?? '';

  const darkVars = extractDefs(darkBlock);
  const lightVars = extractDefs(lightBlock);

  for (const token of [
    '--activity-bar-bg',
    '--surface-recessed',
    '--accent-cyan',
    '--accent-cyan-soft',
    '--accent-cyan-border',
    '--accent-gradient',
    '--accent-gradient-v',
    '--accent-glow-soft',
    '--meter-track',
    '--shadow-card',
  ]) {
    assert.ok(darkVars.has(token), `dark :root must define ${token}`);
    assert.ok(lightVars.has(token), `light theme must define ${token}`);
  }

  for (const [label, block] of [
    ['dark', darkBlock],
    ['light', lightBlock],
  ] as const) {
    const activityBg = tokenVal(block, '--activity-bar-bg');
    const railBg = tokenVal(block, '--rail');
    const canvasBg = tokenVal(block, '--bg');
    assert.notEqual(activityBg, railBg, `${label} Activity Bar and Paseo Rail must form distinct surface layers`);
    assert.notEqual(railBg, canvasBg, `${label} Paseo Rail and Stage canvas must form distinct surface layers`);
  }

  const componentFiles = [
    'components/29-visual-polish.css',
    'components/30-window-chrome.css',
    'components/31-activity-shell.css',
    'components/32-paseo-nav.css',
    'components/33-split-stage.css',
  ];

  for (const rel of componentFiles) {
    const raw = fs.readFileSync(path.join(stylesRoot, rel), 'utf8');
    const lineCount = raw.split(/\r?\n/).length;
    assert.ok(lineCount <= 800, `${rel} must remain <= 800 lines (got ${lineCount})`);

    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(clean),
      false,
      `${rel} must not contain raw hex color literals`,
    );
    assert.equal(
      /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
      false,
      `${rel} must not contain raw rgb()/rgba()/hsl()/hsla() literals`,
    );

    const usedVars = [...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
    const undefinedVars = usedVars.filter(
      (name) =>
        !name.startsWith('--split-') &&
        !name.startsWith('--rail-width') &&
        !name.startsWith('--artifact-width') &&
        !darkVars.has(name),
    );
    assert.deepEqual(
      undefinedVars,
      [],
      `${rel} must not reference undefined CSS variables`,
    );
  }
});

test('Sovrel UI v2 cross-pane 40px/36px alignment and dual-theme shell render cleanly without overflow', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for the UI v2 visual alignment check');
    return;
  }

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    for (const theme of ['dark', 'light'] as const) {
      await page.setContent(`<style>${styles}</style>${desktopMarkup()}`);
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
        document.documentElement.style.colorScheme = nextTheme;
      }, theme);

      const metrics = await page.evaluate(() => {
        const bar = document.querySelector('.activity-bar');
        const rail = document.querySelector('.rail');
        const railTop = document.querySelector('.rail-top');
        const railSearch = document.querySelector('.rail-search');
        const header = document.querySelector('.workspace-header');
        return {
          barWidth: bar ? Math.round(bar.getBoundingClientRect().width) : 0,
          barBg: bar ? getComputedStyle(bar).backgroundColor : '',
          railBg: rail ? getComputedStyle(rail).backgroundColor : '',
          railTopHeight: railTop ? Math.round(railTop.getBoundingClientRect().height) : 0,
          railSearchHeight: railSearch ? Math.round(railSearch.getBoundingClientRect().height) : 0,
          headerHeight: header ? Math.round(header.getBoundingClientRect().height) : 0,
          overflow: document.documentElement.scrollWidth > innerWidth,
        };
      });

      assert.equal(metrics.barWidth, 48, `${theme} Activity Bar must stay 48px wide`);
      assert.equal(metrics.railTopHeight, 40, `${theme} Rail top must stay 40px tall`);
      assert.equal(metrics.headerHeight, 40, `${theme} Workspace header must stay 40px tall`);
      assert.equal(metrics.railSearchHeight, 36, `${theme} Desktop Rail search must align at 36px`);
      assert.notEqual(metrics.barBg, metrics.railBg, `${theme} Activity Bar and Rail backgrounds must be distinct`);
      assert.equal(metrics.overflow, false, `${theme} 1440px UI v2 shell must not overflow horizontally`);
    }
    await page.close();
  } finally {
    await browser.close();
  }
});
