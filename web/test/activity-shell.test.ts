import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { Compass } from 'lucide-react';
import { setLocale } from '../src/i18n/store';
import { loadCss } from './cssStyles';

setLocale('en-US');

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  createActivityRegistry,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar } = await import('../src/views/shell/ActivityBar');
const { GlobalTopBar } = await import('../src/views/shell/GlobalTopBar');
const { MobileTabBar } = await import('../src/views/shell/MobileTabBar');
const { ActivityShell } = await import('../src/views/shell/ActivityShell');
const { ExtensionsSlotView } = await import('../src/views/shell/ExtensionsSlotView');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');

const here = path.dirname(fileURLToPath(import.meta.url));
const activityShellCssPath = path.resolve(
  here,
  '../src/styles/components/31-activity-shell.css',
);
const activityShellCss = fs.readFileSync(activityShellCssPath, 'utf8');
const fullStyles = `${loadCss('theme.css', 'components.css')}\n${activityShellCss}`;

test('ActivityRegistry ships 11 built-in domains and supports dynamic extensions', () => {
  const registry = createActivityRegistry();
  assert.deepEqual(
    registry.list().map((entry) => entry.id),
    ['sessions', 'workspaces', 'plan', 'orchestrate', 'nodes', 'extensions', 'usage', 'schedules', 'recap', 'image-studio', 'models'],
  );
  assert.equal(registry.get('sessions')?.keepAlive, true);
  assert.equal(registry.get('workspaces')?.keepAlive, true);
  assert.equal(registry.get('models')?.builtIn, true);

  let notifications = 0;
  const unsub = registry.subscribe(() => {
    notifications += 1;
  });

  const before = registry.getSnapshot();
  const remove = registry.register({
    id: 'custom-radar',
    label: 'Radar',
    icon: Compass,
    order: 25,
  });
  const after = registry.getSnapshot();
  assert.notEqual(before, after);
  assert.equal(notifications, 1);
  assert.deepEqual(
    registry.list().map((entry) => entry.id),
    ['sessions', 'workspaces', 'plan', 'orchestrate', 'custom-radar', 'nodes', 'extensions', 'usage', 'schedules', 'recap', 'image-studio', 'models'],
  );
  assert.equal(registry.get('custom-radar')?.builtIn, false);

  assert.throws(
    () =>
      registry.register({
        id: 'sessions',
        label: 'Hijack',
        icon: Compass,
        order: 1,
      }),
    /Cannot overwrite built-in activity/,
  );
  assert.equal(registry.unregister('sessions'), false);

  remove();
  assert.equal(notifications, 2);
  assert.deepEqual(
    registry.list().map((entry) => entry.id),
    ['sessions', 'workspaces', 'plan', 'orchestrate', 'nodes', 'extensions', 'usage', 'schedules', 'recap', 'image-studio', 'models'],
  );
  unsub();
});

test('WorkspaceHeader removes duplicate global buttons, exposes 4-in-1 inspector, and omits duplicate speed pill and windowControls', () => {
  setLocale('en-US');
  const enMarkup = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'worker',
      inspectorOpen: true,
      onInspector: () => {},
      windowControls: createElement(
        'div',
        { className: 'window-controls-stub', 'data-testid': 'wc-slot' },
        'WC',
      ),
    }),
  );

  assert.doesNotMatch(enMarkup, /aria-label="Approval inbox/);
  assert.doesNotMatch(enMarkup, /aria-label="Tasks"/);
  assert.doesNotMatch(enMarkup, /aria-label="Settings"/);
  assert.doesNotMatch(enMarkup, /aria-label="Codex Worker"/);
  assert.doesNotMatch(enMarkup, /data-testid="agent-speed-pill"/);
  assert.doesNotMatch(enMarkup, /data-testid="wc-slot"/);
  assert.match(enMarkup, /data-inspector-mode="changes"/);
  assert.match(enMarkup, /data-inspector-mode="terminal"/);
  assert.match(enMarkup, /data-testid="workspace-header-more"/);
  assert.doesNotMatch(enMarkup, /data-inspector-mode="preview"/);
  assert.match(enMarkup, /data-inspector-mode="worker"/);
  assert.match(enMarkup, /Show Orchestration \/ Agents/);
  const enMoreMarkup = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'changes',
      inspectorOpen: false,
      defaultMoreOpen: true,
      onInspector: () => {},
    }),
  );
  assert.match(enMoreMarkup, /data-testid="workspace-header-more-menu"/);
  assert.match(enMoreMarkup, /data-inspector-menu-mode="git"/);
  assert.match(enMoreMarkup, /data-inspector-menu-mode="preview"/);
  assert.match(enMoreMarkup, /data-inspector-menu-mode="worker"/);
  assert.match(enMarkup, /<header[^>]*data-tauri-drag-region=""/);
  assert.doesNotMatch(enMarkup, /workspace-header__title/);
  assert.match(enMarkup, /workspace-header__spacer"[^>]*data-tauri-drag-region=""/);
  assert.match(enMarkup, /workspace-header__actions"[^>]*data-tauri-drag-region="false"/);
  assert.match(enMarkup, /workspace-header__rail"[^>]*data-tauri-drag-region="false"/);

  const topBarMarkup = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: 'Sessions',
      contextLabel: 'Workspace alpha',
      onOpenCommandPalette: () => {},
      windowControls: createElement(
        'div',
        { className: 'window-controls-stub', 'data-testid': 'wc-slot' },
        'WC',
      ),
    }),
  );
  assert.match(topBarMarkup, /data-testid="global-top-bar"/);
  assert.match(topBarMarkup, /data-tauri-drag-region=""/);
  assert.match(topBarMarkup, /data-testid="global-command-trigger"/);
  assert.match(topBarMarkup, /Ctrl\+K/);
  assert.match(topBarMarkup, /data-testid="agent-speed-pill"/);
  assert.match(topBarMarkup, /data-testid="wc-slot"/);

  setLocale('zh-CN');
  const zhMarkup = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: '工作空间',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'worker',
      inspectorOpen: true,
      onInspector: () => {},
    }),
  );
  assert.match(zhMarkup, /显示 编排 \/ Agents/);
  setLocale('en-US');
});

test('ActivityBar and MobileTabBar preserve Inbox and Settings aria-labels with global badge', () => {
  setLocale('en-US');
  const barMarkup = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 4,
      inboxLabel: 'Approval inbox (4)',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(barMarkup, /data-activity-id="sessions"[^>]*aria-current="page"/);
  assert.match(barMarkup, /data-activity-id="workspaces"/);
  assert.match(barMarkup, /data-activity-id="plan"/);
  assert.match(barMarkup, /data-activity-id="models"/);
  assert.doesNotMatch(barMarkup, /data-activity-id="meetings"/);
  assert.match(barMarkup, /data-testid="activity-bar-more"/);
  assert.doesNotMatch(barMarkup, /data-activity-id="orchestrate"/);
  assert.doesNotMatch(barMarkup, /data-activity-id="nodes"/);
  assert.doesNotMatch(barMarkup, /data-activity-id="extensions"/);
  assert.match(barMarkup, /aria-label="Approval inbox \(4\)"/);
  assert.match(barMarkup, /class="activity-bar__badge"[^>]*>4</);
  assert.match(
    barMarkup,
    /data-activity-action="settings"[^>]*aria-label="Settings"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/,
  );
  assert.doesNotMatch(barMarkup, /data-testid="settings-quick-popover"/);

  const settingsOpenMarkup = renderToStaticMarkup(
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
  assert.match(
    settingsOpenMarkup,
    /data-activity-action="settings"[^>]*aria-expanded="true"[^>]*aria-controls="settings-quick-popover"/,
  );
  assert.match(settingsOpenMarkup, /data-testid="settings-quick-popover"/);

  const mobileMarkup = renderToStaticMarkup(
    createElement(MobileTabBar, {
      activeActivity: 'nodes',
      onSelectActivity: () => {},
      attentionCount: 2,
      inboxLabel: 'Approval inbox (2)',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(mobileMarkup, /data-mobile-tab="sessions"/);
  assert.match(mobileMarkup, /data-mobile-tab="orchestrate"/);
  assert.match(mobileMarkup, /data-mobile-tab="nodes"[^>]*aria-current="page"/);
  assert.match(mobileMarkup, /data-mobile-tab="inbox"[^>]*aria-label="Approval inbox \(2\)"/);
  assert.match(
    mobileMarkup,
    /data-mobile-tab="more"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/,
  );
});

test('ExtensionsSlotView renders registered domains, dual tabs, and ADR boundaries', () => {
  setLocale('en-US');
  const markup = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      autoLoad: false,
    }),
  );
  assert.match(markup, /Registered activities/);
  assert.match(markup, /Local Plugins/);
  assert.match(markup, /Collab Channel/);
  assert.match(markup, /ADR 0017/);
  assert.match(markup, /ADR 0025/);
  assert.match(markup, /Keep-alive/);
});

test('31-activity-shell.css uses zero hex or rgb/hsl color literals', () => {
  const withoutComments = activityShellCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b/.test(withoutComments),
    false,
    '31-activity-shell.css must not contain hex color literals',
  );
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(withoutComments),
    false,
    '31-activity-shell.css must not contain rgb()/rgba()/hsl() literals',
  );
});

test('ActivityShell keeps sessions mounted while hidden and adapts between 48px desktop bar and mobile tab bar', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for the activity shell layout fixture');
    return;
  }

  try {
    setLocale('en-US');
    const renderShellHtml = (activeActivity: 'sessions' | 'orchestrate') =>
      renderToStaticMarkup(
        createElement(ActivityShell, {
          activities: BUILT_IN_ACTIVITIES,
          activeActivity,
          onSelectActivity: () => {},
          attentionCount: 3,
          inboxLabel: 'Approval inbox (3)',
          onOpenInbox: () => {},
          onOpenSettings: () => {},
          canvasTitle: activeActivity === 'orchestrate' ? 'Plan & Orchestrate' : '',
          canvasSubtitle:
            activeActivity === 'orchestrate' ? 'Control center' : '',
          sessionsSurface: createElement(
            'div',
            { className: 'console', style: { '--rail-width': '272px' } as React.CSSProperties },
            createElement(
              'aside',
              { className: 'rail' },
              createElement(
                'div',
                { className: 'rail-top' },
                createElement('span', { className: 'rail-title' }, 'Sessions'),
              ),
            ),
            createElement(
              'main',
              { className: 'workbench' },
              createElement(WorkspaceHeader, {
                title: 'Workspace alpha',
                railCollapsed: false,
                onToggleRail: () => {},
                inspector: 'changes',
                inspectorOpen: false,
                onInspector: () => {},
              }),
              createElement(
                'div',
                { className: 'workbench-empty', 'data-testid': 'live-session-node' },
                'Mounted session',
              ),
            ),
          ),
          activeCanvas:
            activeActivity === 'orchestrate'
              ? createElement('div', { className: 'canvas-card' }, 'Control center')
              : null,
        }),
      );

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>${fullStyles}</style>${renderShellHtml('sessions')}`);
    const topBarRect = await page.locator('.global-top-bar').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height), bottom: Math.round(rect.bottom) };
    });
    const activityBarRect = await page.locator('.activity-bar').evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: Math.round(rect.width), top: Math.round(rect.top) };
    });
    assert.equal(topBarRect.width, 1440, 'GlobalTopBar must span 100% viewport width');
    assert.equal(topBarRect.height, 40, 'GlobalTopBar must keep 40px height');
    assert.equal(activityBarRect.width, 48, 'desktop ActivityBar must be 48px wide');
    assert.ok(
      activityBarRect.top >= topBarRect.bottom,
      `ActivityBar must start strictly below GlobalTopBar (${activityBarRect.top} >= ${topBarRect.bottom})`,
    );
    assert.equal(
      await page.locator('.workspace-header').evaluate((el) => el.getBoundingClientRect().height),
      40,
      'WorkspaceHeader must keep 40px height',
    );
    assert.equal(
      await page.locator('.mobile-tab-bar').isVisible(),
      false,
      'MobileTabBar must be hidden on desktop',
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'desktop ActivityShell must not overflow horizontally',
    );

    await page.setContent(`<style>${fullStyles}</style>${renderShellHtml('orchestrate')}`);
    assert.equal(
      await page.locator('[data-testid="live-session-node"]').count(),
      1,
      'sessions subtree stays mounted in the DOM when Orchestrate canvas is active',
    );
    assert.equal(
      await page.locator('[data-sessions-keepalive="true"]').isVisible(),
      false,
      'sessions subtree is visually hidden while Orchestrate canvas is active',
    );
    assert.equal(
      await page.locator('[data-activity-canvas="orchestrate"]').isVisible(),
      true,
      'Orchestrate full-canvas view is visible',
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.setContent(`<style>${fullStyles}</style>${renderShellHtml('sessions')}`);
    assert.equal(
      await page.locator('.activity-bar').isVisible(),
      false,
      'desktop ActivityBar must be hidden below 768px',
    );
    assert.equal(
      await page.locator('.mobile-tab-bar').isVisible(),
      true,
      'MobileTabBar must be visible below 768px',
    );
    const mobileButtons = await page
      .locator('.mobile-tab-bar__item')
      .evaluateAll((elements) =>
        elements.map((element) => {
          const rect = element.getBoundingClientRect();
          return { width: rect.width, height: rect.height };
        }),
      );
    assert.equal(mobileButtons.length, 5);
    for (const button of mobileButtons) {
      assert.ok(
        button.width >= 44 && button.height >= 44,
        `mobile tab target must be >= 44x44, got ${JSON.stringify(button)}`,
      );
    }
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      '390px ActivityShell must not overflow horizontally',
    );
    const crowded = renderToStaticMarkup(createElement(ActivityShell, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'nodes',
      onSelectActivity: () => {},
      attentionCount: 112,
      inboxLabel: 'Inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
      sessionsSurface: null,
      canvasTitle: 'Nodes & Remote',
      speedSlot: createElement('div', { className: 'agent-speed-root' },
        createElement('button', { className: 'agent-speed-pill' },
          createElement('span', { className: 'agent-speed-pill__dot' }),
          createElement('span', { className: 'agent-speed-pill__text' }, '12 active · 12345.6 tok/s'))),
      windowControls: createElement('div', { className: 'window-controls' },
        [1, 2, 3].map((key) => createElement('button', { key, className: 'window-controls__button' }))),
    }));
    await page.setContent(`<style>${fullStyles}</style>${crowded}`);
    for (const width of [1440, 1024, 820, 768, 640, 390, 320]) {
      await page.setViewportSize({ width, height: 360 });
      const result = await page.evaluate(() => {
        const [command, speed, controls, footer, nav] = [
          '.global-top-bar__command', '.agent-speed-pill', '.window-controls',
          '.activity-bar__footer', '.activity-bar__nav',
        ].map((selector) => document.querySelector(selector)!.getBoundingClientRect());
        return {
          clear: command.right <= speed.left && speed.right <= controls.left && controls.right <= innerWidth,
          footer: footer.bottom <= innerHeight,
          nav: nav.bottom <= footer.top,
        };
      });
      assert.deepEqual(result, { clear: true, footer: true, nav: true }, `toolbar geometry at ${width}`);
    }
  } finally {
    await browser.close();
  }
});
