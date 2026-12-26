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
import { loadCss } from './cssStyles';
import { THEME_SKINS, loadThemeMode, loadThemeSkin, loadUiFontSize } from '../src/lib/prefs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  DEFAULT_APPEARANCE_STUDIO_PREFS,
  loadAppearanceStudioPrefs,
  setAppearanceStudioPrefs,
} from '../src/lib/uiAppearancePrefs';
import type { Host, LogicalProject } from '../src/lib/api';
import {
  consumePendingSettingsGroup,
  consumePendingSettingsSection,
  setPendingSettingsTarget,
} from '../src/views/settings/view';

Object.assign(globalThis, { React });

const { SettingsQuickPopover, computeSettingsPopoverPosition } = await import(
  '../src/views/shell/SettingsQuickPopover'
);
const { ActivityBar } = await import('../src/views/shell/ActivityBar');
const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const { Rail } = await import('../src/components/Rail');
const { WorkspaceOnlyRail } = await import('../src/views/workspace/WorkspaceOnlyRail');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

const sampleHost: Host = {
  id: 'local-1',
  name: 'Local Host',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: '0.1.75',
};

const sampleProject = {
  id: 'proj-1',
  name: 'Alpha',
  workspaces: [],
} as LogicalProject;

function makeMemoryWindow() {
  const map = new Map<string, string>();
  return {
    map,
    localStorage: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      removeItem: (key: string) => {
        map.delete(key);
      },
    },
  };
}

test('computeSettingsPopoverPosition anchors above-right and clamps within viewport bounds', () => {
  const desktop = computeSettingsPopoverPosition(
    { top: 840, right: 44, bottom: 876, left: 8 },
    { width: 1440, height: 900 },
  );
  assert.equal(desktop.left, 52);
  assert.equal(desktop.bottom, 44);
  assert.ok(desktop.maxHeight >= 800);

  const narrow = computeSettingsPopoverPosition(
    { top: 400, right: 200, bottom: 436, left: 164 },
    { width: 320, height: 500 },
  );
  assert.equal(narrow.left, 14);
  assert.equal(narrow.bottom, 64);
  assert.equal(narrow.maxHeight, 422);

  const tiny = computeSettingsPopoverPosition(
    { top: 20, right: 44, bottom: 56, left: 8 },
    { width: 280, height: 220 },
  );
  assert.equal(tiny.left, 14);
  assert.ok(tiny.bottom <= 100);
  assert.ok(tiny.maxHeight >= 200);
});

test('SettingsQuickPopover renders instant controls, 8 skins, grouping toggle, 5 Level-1 shortcuts, and utilities in en-US and zh-CN', () => {
  const win = makeMemoryWindow();
  configureDesktopBridge(createBrowserDesktopBridge(win as unknown as Window));
  setAppearanceStudioPrefs({ ...DEFAULT_APPEARANCE_STUDIO_PREFS });
  setLocale('en-US');

  const enHtml = renderToStaticMarkup(
    createElement(SettingsQuickPopover, {
      versionLabel: '0.1.75',
      onOpenSettings: () => {},
      onOpenCommandPalette: () => {},
      onClose: () => {},
    }),
  );

  assert.match(enHtml, /role="menu"/);
  assert.match(enHtml, /data-testid="settings-quick-popover"/);

  // Theme modes (dark / light / system).
  assert.match(enHtml, /data-quick-theme="dark"/);
  assert.match(enHtml, /data-quick-theme="light"/);
  assert.match(enHtml, /data-quick-theme="system"/);

  // All 8 THEME_SKINS swatches rendered.
  assert.equal((enHtml.match(/data-quick-skin="/g) ?? []).length, 8);
  for (const skin of THEME_SKINS) {
    assert.match(enHtml, new RegExp(`data-quick-skin="${skin.value}"`));
  }

  // UI density + font size stepper + sidebar grouping + language.
  assert.match(enHtml, /data-quick-density="compact"/);
  assert.match(enHtml, /data-quick-density="comfortable"/);
  assert.match(enHtml, /data-quick-density="spacious"/);
  assert.match(enHtml, /data-quick-font="decrease"/);
  assert.match(enHtml, /data-quick-font="increase"/);
  assert.match(enHtml, /data-testid="settings-quick-font-value"[^>]*>18px</);
  assert.match(enHtml, /aria-checked="true"[^>]*data-quick-grouping="by-host"/);
  assert.match(enHtml, /aria-checked="false"[^>]*data-quick-grouping="by-project"/);
  assert.match(enHtml, /data-quick-locale="zh-CN"/);
  assert.match(enHtml, /aria-checked="true"[^>]*data-quick-locale="en-US"/);

  // 6 middle Level-1 shortcuts wired to exact group/section targets.
  assert.match(enHtml, /data-quick-section="appearance"[^>]*data-target-group="general"[^>]*data-target-section="preferences"/);
  assert.match(enHtml, /data-quick-section="models"[^>]*data-target-group="provider-accounts"/);
  assert.match(enHtml, /data-quick-section="account"[^>]*data-target-group="account"[^>]*data-target-section="account-profile"/);
  assert.match(enHtml, /data-quick-section="hosts"[^>]*data-target-group="hosts"[^>]*data-target-section="hosts"/);
  assert.match(enHtml, /data-quick-section="security"[^>]*data-target-group="security"/);
  assert.match(enHtml, /data-quick-section="voice"[^>]*data-target-group="voice"[^>]*data-target-section="voice-input"/);

  // Lower global utilities.
  assert.match(enHtml, /data-quick-action="command-palette"/);
  assert.match(enHtml, /Ctrl\+K/);
  assert.match(enHtml, /data-quick-action="shortcuts"/);
  assert.match(enHtml, /data-quick-action="open-all-settings"/);
  assert.match(enHtml, /Ctrl\+,/);
  assert.match(enHtml, /data-quick-action="about"/);
  assert.match(enHtml, /data-testid="settings-quick-version"[^>]*>v0\.1\.75</);

  // zh-CN localized rendering.
  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(SettingsQuickPopover, {
      versionLabel: '0.1.75',
      onOpenSettings: () => {},
      onClose: () => {},
    }),
  );
  assert.match(zhHtml, /快捷设置/);
  assert.match(zhHtml, /外观与界面/);
  assert.match(zhHtml, /AI 模型与 CLI 账号/);
  assert.match(zhHtml, /Sovrel 账号与登录/);
  assert.match(zhHtml, /主机与连接/);
  assert.match(zhHtml, /安全与外部 MCP/);
  assert.match(zhHtml, /语音与输入/);
  assert.match(zhHtml, /按机器/);
  assert.match(zhHtml, /按项目/);
  assert.match(zhHtml, /打开全部设置/);
  assert.match(zhHtml, /关于 Sovrel/);
  setLocale('en-US');
});

test('Rail and WorkspaceOnlyRail remove duplicate bottom-right Settings gear while keeping Host dropdown and Add Host', () => {
  setLocale('en-US');
  const railHtml = renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'u1', username: 'dev', role: 'admin' },
      hosts: [sampleHost],
      sessionsByHost: new Map([[sampleHost.id, []]]),
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects: [],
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
      onSearch: () => {},
      onRetrySessions: () => {},
      onHostFilter: () => {},
      onProviderFilter: () => {},
      onStatusFilter: () => {},
      onProjectFilter: () => {},
      onSelectSession: () => {},
      onNewSession: () => {},
      onOpenWorkspace: () => {},
      onAddHost: () => {},
      onEditHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  const railFooter = railHtml.match(/<footer class="rail-foot rail-hostbar"[\s\S]*?<\/footer>/)?.[0] ?? '';
  assert.ok(railFooter, 'Rail footer must exist');
  assert.match(railFooter, /aria-label="Host"/);
  assert.match(railFooter, /aria-label="Add Host"/);
  assert.doesNotMatch(railFooter, /aria-label="Settings"/);

  const wsRailHtml = renderToStaticMarkup(
    createElement(WorkspaceOnlyRail, {
      hosts: [sampleHost],
      sessionsByHost: new Map([[sampleHost.id, []]]),
      projectsByHost: new Map(),
      logicalProjects: [sampleProject],
      loadingSessions: false,
      hostFilter: 'all',
      selectedWorkspaceKey: null,
      unread: new Set(),
      indexWarning: null,
      onHostFilter: () => {},
      onRetrySessions: () => {},
      onSelectWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
      onImportProjects: () => {},
      onAddHost: () => {},
      onOpenSettings: () => {},
    }),
  );
  const wsFooter = wsRailHtml.match(/<footer class="rail-foot rail-hostbar"[\s\S]*?<\/footer>/)?.[0] ?? '';
  assert.ok(wsFooter, 'WorkspaceOnlyRail footer must exist');
  assert.match(wsFooter, /aria-label="Host"/);
  assert.match(wsFooter, /aria-label="Add Host"/);
  assert.doesNotMatch(wsFooter, /aria-label="Settings"/);
});

test('pending settings target helpers and SettingsDrawer open directly on target group/section', () => {
  setPendingSettingsTarget('voice', 'voice-input');
  assert.equal(consumePendingSettingsGroup(), 'voice');
  assert.equal(consumePendingSettingsSection(), 'voice-input');
  assert.equal(consumePendingSettingsGroup(), null);
  assert.equal(consumePendingSettingsSection(), null);

  setLocale('en-US');
  const drawerHtml = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u1', username: 'dev', role: 'admin' },
      hosts: [sampleHost],
      logicalProjects: [sampleProject],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => sampleHost,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'voice',
      initialSection: 'voice-input',
    }),
  );
  assert.match(drawerHtml, /id="settings-group-voice"[^>]*aria-selected="true"/);
  assert.match(drawerHtml, /data-settings-section="voice-input"/);
  assert.match(drawerHtml, /data-settings-section="voice-duplex"/);
});

test('81-settings-quick-popover.css obeys semantic tokens, zero hex/rgba literals, and is imported by components.css', () => {
  const componentsCss = fs.readFileSync(path.join(stylesDir, 'components.css'), 'utf8');
  assert.match(componentsCss, /81-settings-quick-popover\.css/);

  const css = fs.readFileSync(
    path.join(stylesDir, 'components/81-settings-quick-popover.css'),
    'utf8',
  );
  assert.ok(css.split(/\r?\n/).length <= 800);
  // theme.test.ts scans raw file text without stripping comments.
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
  assert.doesNotMatch(css, /\bhsla?\s*\(/i);
  assert.doesNotMatch(css, /backdrop-filter\s*:\s*blur/i);
  assert.doesNotMatch(css, /transition\s*:[^;]*(?:color|background-color)/i);

  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const skinsCss = fs.readFileSync(path.join(stylesDir, 'skins.css'), 'utf8');
  const themeVars = new Set(
    [...(themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '').matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(
      (m) => m[1],
    ),
  );
  const skinVars = new Set(
    [...(skinsCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '').matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(
      (m) => m[1],
    ),
  );
  const usedVars = [...new Set([...css.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const unknown = usedVars.filter((name) => !themeVars.has(name) && !skinVars.has(name));
  assert.deepEqual(unknown, [], `unknown CSS vars: ${unknown.join(', ')}`);

  // Hotspot line-count guardrails.
  const srcRoot = path.resolve(here, '../src');
  for (const rel of [
    'views/ConsoleView.tsx',
    'components/Rail.tsx',
    'views/workspace/WorkspaceOnlyRail.tsx',
    'views/SettingsDrawer.tsx',
    'views/shell/ActivityBar.tsx',
    'views/shell/SettingsQuickPopover.tsx',
  ]) {
    const lines = fs.readFileSync(path.join(srcRoot, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 800, `${rel} exceeded 800 lines (${lines})`);
  }
});

test('SettingsQuickPopover interactive controls stay open, persist prefs live, and ActivityBar gear stays wired', () => {
  const win = makeMemoryWindow();
  configureDesktopBridge(createBrowserDesktopBridge(win as unknown as Window));
  setLocale('en-US');

  assert.equal(loadThemeMode(), 'system');
  assert.equal(loadThemeSkin(), 'sovrel-cyan');
  assert.equal(loadUiFontSize(), 18);
  assert.equal(loadAppearanceStudioPrefs().sidebarGrouping, 'by-host');

  const barClosed = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(barClosed, /data-activity-action="settings"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(barClosed, /data-testid="settings-quick-popover"/);

  const barOpen = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      defaultSettingsMenuOpen: true,
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(barOpen, /data-activity-action="settings"[^>]*aria-expanded="true"/);
  assert.match(barOpen, /data-testid="settings-quick-popover"/);
});

test('ActivityBar gear opens SettingsQuickPopover with live instant controls, Esc, outside click, arrow keys, and section navigation', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
      headless: true,
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for SettingsQuickPopover interaction test');
    return;
  }

  const entrySource = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { setLocale } from './web/src/i18n/store';
    import { initTheme } from './web/src/lib/prefs';
    import { ActivityBar } from './web/src/views/shell/ActivityBar';
    import { BUILT_IN_ACTIVITIES } from './web/src/views/shell/activityRegistry';

    setLocale('en-US');
    initTheme();
    const events = [];
    window.__events = events;

    createRoot(document.getElementById('root')).render(
      React.createElement('div', { style: { display: 'flex', height: '100vh', width: '100vw' } },
        React.createElement(ActivityBar, {
          activities: BUILT_IN_ACTIVITIES,
          activeActivity: 'sessions',
          onSelectActivity: (id) => events.push('activity:' + id),
          attentionCount: 0,
          inboxLabel: 'Approval inbox',
          onOpenInbox: () => events.push('inbox'),
          onOpenSettings: (group, section) => events.push('settings:' + (group || '') + ':' + (section || '')),
          onOpenCommandPalette: () => events.push('palette'),
        }),
        React.createElement('button', { id: 'outside', type: 'button', style: { margin: '24px' } }, 'Outside'),
      ),
    );
  `;

  try {
    const bundle = await build({
      stdin: {
        contents: entrySource,
        resolveDir: path.resolve(here, '../..'),
        loader: 'tsx',
        sourcefile: 'settings-popover-fixture.tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = loadCss('theme.css', 'components.css');
    const js = bundle.outputFiles[0]!.text;

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
    await page.addScriptTag({ content: js });

    const gear = page.locator('[data-activity-action="settings"]');
    const popover = page.getByTestId('settings-quick-popover');

    // Open popover instead of jumping directly to full Settings.
    await gear.click();
    await popover.waitFor({ state: 'visible' });
    assert.equal(await gear.getAttribute('aria-expanded'), 'true');
    const bounds = await page.evaluate(() => {
      const g = document.querySelector('[data-activity-action="settings"]')!.getBoundingClientRect();
      const p = document.querySelector('[data-testid="settings-quick-popover"]')!.getBoundingClientRect();
      return { gearRight: g.right, pLeft: p.left, pRight: p.right, pTop: p.top, pBottom: p.bottom, vw: innerWidth, vh: innerHeight };
    });
    assert.ok(bounds.pLeft >= bounds.gearRight, 'popover must sit to the right of ActivityBar trigger');
    assert.ok(bounds.pTop >= 0 && bounds.pRight <= bounds.vw && bounds.pBottom <= bounds.vh, 'popover must stay inside viewport');
    assert.deepEqual(await page.evaluate(() => (window as unknown as { __events: string[] }).__events), []);

    // Instant controls apply live WITHOUT closing the popover.
    await page.locator('[data-quick-theme="light"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
    await page.locator('[data-quick-skin="emerald-forest"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), 'emerald-forest');
    await page.locator('[data-quick-density="compact"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.density), 'compact');
    await page.locator('[data-quick-font="increase"]').click();
    assert.equal(await page.getByTestId('settings-quick-font-value').textContent(), '19px');
    await page.locator('[data-quick-grouping="by-project"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.sidebarGrouping), 'by-project');
    await page.locator('[data-quick-locale="zh-CN"]').click();
    assert.equal(await popover.getAttribute('aria-label'), '快捷设置');
    await page.locator('[data-quick-locale="en-US"]').click();
    assert.equal(await popover.getAttribute('aria-label'), 'Quick settings');
    assert.equal(await popover.isVisible(), true, 'instant controls must keep popover open');

    // Keyboard ArrowDown / ArrowUp moves focus cleanly inside menu ([system, light, dark] order).
    await page.locator('[data-quick-theme="system"]').focus();
    await page.keyboard.press('ArrowDown');
    const afterDown = await page.evaluate(() => document.activeElement?.getAttribute('data-quick-theme'));
    assert.equal(afterDown, 'light');
    await page.keyboard.press('ArrowUp');
    const afterUp = await page.evaluate(() => document.activeElement?.getAttribute('data-quick-theme'));
    assert.equal(afterUp, 'system');

    // Escape closes popover and restores focus to gear trigger.
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden' });
    const focusedAction = await page.evaluate(() => document.activeElement?.getAttribute('data-activity-action'));
    assert.equal(focusedAction, 'settings');

    // Outside click closes popover.
    await gear.click();
    await popover.waitFor({ state: 'visible' });
    await page.locator('#outside').click();
    await popover.waitFor({ state: 'hidden' });

    // Middle Level-1 shortcuts & lower utilities close popover and emit exact targets.
    const clicks: Array<{ selector: string; expected: string }> = [
      { selector: '[data-quick-section="appearance"]', expected: 'settings:general:preferences' },
      { selector: '[data-quick-section="models"]', expected: 'settings:provider-accounts:provider-accounts' },
      { selector: '[data-quick-section="account"]', expected: 'settings:account:account-profile' },
      { selector: '[data-quick-section="hosts"]', expected: 'settings:hosts:hosts' },
      { selector: '[data-quick-section="security"]', expected: 'settings:security:' },
      { selector: '[data-quick-section="voice"]', expected: 'settings:voice:voice-input' },
      { selector: '[data-quick-action="command-palette"]', expected: 'palette' },
      { selector: '[data-quick-action="shortcuts"]', expected: 'settings:shortcuts:shortcuts' },
      { selector: '[data-quick-action="open-all-settings"]', expected: 'settings::' },
      { selector: '[data-quick-action="about"]', expected: 'settings:diagnostics:diagnostics' },
    ];
    for (const step of clicks) {
      await gear.click();
      await popover.waitFor({ state: 'visible' });
      await page.locator(step.selector).click();
      await popover.waitFor({ state: 'hidden' });
    }
    const events = await page.evaluate(() => (window as unknown as { __events: string[] }).__events);
    assert.deepEqual(events, clicks.map((c) => c.expected));

    await page.close();
  } finally {
    await browser.close();
  }
});
