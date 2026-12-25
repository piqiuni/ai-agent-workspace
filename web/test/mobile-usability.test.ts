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
import {
  attachMobileViewportSync,
  computeMobileViewportMetrics,
  MOBILE_KEYBOARD_INSET_THRESHOLD,
  type MobileViewportRootLike,
  type MobileViewportWindowLike,
  type MobileVisualViewportLike,
} from '../src/lib/mobileViewport';
import { loadCss } from './cssStyles';

setLocale('en-US');

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });

const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const { MobileTabBar, isMobileMoreActive } = await import(
  '../src/views/shell/MobileTabBar'
);
const { MobileMoreSheet, buildMobileMoreItems } = await import(
  '../src/views/shell/MobileMoreSheet'
);
const { ActivityShell } = await import('../src/views/shell/ActivityShell');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('computeMobileViewportMetrics and attachMobileViewportSync track visualViewport and clean up cleanly', () => {
  assert.equal(MOBILE_KEYBOARD_INSET_THRESHOLD, 100);

  assert.deepEqual(
    computeMobileViewportMetrics({
      innerHeight: 844,
      visualViewport: { height: 844, offsetTop: 0 },
    }),
    { height: 844, keyboardInset: 0, keyboardOpen: false },
  );

  assert.deepEqual(
    computeMobileViewportMetrics({
      innerHeight: 844,
      visualViewport: { height: 500, offsetTop: 0 },
    }),
    { height: 500, keyboardInset: 344, keyboardOpen: true },
  );

  // Offset top reduces computed bottom keyboard inset cleanly and never goes negative.
  assert.deepEqual(
    computeMobileViewportMetrics({
      innerHeight: 800,
      visualViewport: { height: 750, offsetTop: 60 },
    }),
    { height: 750, keyboardInset: 0, keyboardOpen: false },
  );

  // Fallback when visualViewport is unavailable
  assert.deepEqual(
    computeMobileViewportMetrics({
      innerHeight: 812,
      visualViewport: null,
    }),
    { height: 812, keyboardInset: 0, keyboardOpen: false },
  );

  const props = new Map<string, string>();
  const attrs = new Map<string, string>();
  const root: MobileViewportRootLike = {
    style: {
      setProperty: (name, value) => props.set(name, value),
      removeProperty: (name) => props.delete(name),
    },
    setAttribute: (name, value) => attrs.set(name, value),
    removeAttribute: (name) => attrs.delete(name),
  };

  const winListeners = new Map<string, Set<() => void>>();
  const vvListeners = new Map<string, Set<() => void>>();
  const vv: MobileVisualViewportLike = {
    height: 844,
    offsetTop: 0,
    addEventListener: (type, fn) => {
      if (!vvListeners.has(type)) vvListeners.set(type, new Set());
      vvListeners.get(type)!.add(fn);
    },
    removeEventListener: (type, fn) => {
      vvListeners.get(type)?.delete(fn);
    },
  };
  const fakeWin: MobileViewportWindowLike = {
    innerHeight: 844,
    visualViewport: vv,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type)!.add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    },
  };

  const dispose = attachMobileViewportSync(fakeWin, { documentElement: root });
  assert.equal(props.get('--mobile-vh'), '844px');
  assert.equal(props.get('--mobile-kb-inset'), '0px');
  assert.equal(attrs.has('data-mobile-keyboard'), false);

  // Simulate soft keyboard opening
  vv.height = 490;
  for (const fn of vvListeners.get('resize') ?? []) fn();
  assert.equal(props.get('--mobile-vh'), '490px');
  assert.equal(props.get('--mobile-kb-inset'), '354px');
  assert.equal(attrs.get('data-mobile-keyboard'), 'open');

  // Simulate soft keyboard closing via scroll event
  vv.height = 844;
  for (const fn of vvListeners.get('scroll') ?? []) fn();
  assert.equal(props.get('--mobile-vh'), '844px');
  assert.equal(props.get('--mobile-kb-inset'), '0px');
  assert.equal(attrs.has('data-mobile-keyboard'), false);

  // Cleanup removes listeners and clears root CSS vars/attributes
  dispose();
  assert.equal(winListeners.get('resize')?.size ?? 0, 0);
  assert.equal(winListeners.get('orientationchange')?.size ?? 0, 0);
  assert.equal(vvListeners.get('resize')?.size ?? 0, 0);
  assert.equal(vvListeners.get('scroll')?.size ?? 0, 0);
  assert.equal(props.size, 0);
  assert.equal(attrs.size, 0);
});

test('MobileTabBar renders 5 keys and highlights More for drawer, settings, and tucked domains', () => {
  assert.equal(isMobileMoreActive({ activeActivity: 'sessions' }), false);
  assert.equal(isMobileMoreActive({ activeActivity: 'orchestrate' }), false);
  assert.equal(isMobileMoreActive({ activeActivity: 'nodes' }), false);
  assert.equal(isMobileMoreActive({ activeActivity: 'extensions' }), true);
  assert.equal(isMobileMoreActive({ activeActivity: 'usage' }), true);
  assert.equal(
    isMobileMoreActive({ activeActivity: 'sessions', settingsOpen: true }),
    true,
  );
  assert.equal(
    isMobileMoreActive({ activeActivity: 'sessions', moreOpen: true }),
    true,
  );
  assert.equal(
    isMobileMoreActive({ activeActivity: 'extensions', inboxOpen: true }),
    false,
  );

  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(MobileTabBar, {
      activeActivity: 'extensions',
      onSelectActivity: () => {},
      attentionCount: 5,
      inboxLabel: '审批收件箱 (5)',
      moreOpen: true,
      onOpenInbox: () => {},
      onOpenMore: () => {},
    }),
  );
  assert.match(html, /data-mobile-tab="sessions"/);
  assert.match(html, /data-mobile-tab="orchestrate"/);
  assert.match(html, /data-mobile-tab="nodes"/);
  assert.match(html, /data-mobile-tab="inbox"/);
  assert.match(
    html,
    /class="mobile-tab-bar__item is-active"[^>]*data-mobile-tab="more"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="true"/,
  );
  assert.match(html, />更多</);
  setLocale('en-US');
});

test('MobileMoreSheet renders Extensions and Settings and automatically surfaces Usage when registered', () => {
  setLocale('en-US');

  const closed = renderToStaticMarkup(
    createElement(MobileMoreSheet, {
      open: false,
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      onOpenSettings: () => {},
      onClose: () => {},
    }),
  );
  assert.equal(closed, '');

  // Without usage registered (graceful fallback)
  const activitiesWithoutUsage = BUILT_IN_ACTIVITIES.filter((a) => a.id !== 'usage');
  const withoutUsage = renderToStaticMarkup(
    createElement(MobileMoreSheet, {
      open: true,
      activities: activitiesWithoutUsage,
      activeActivity: 'extensions',
      onSelectActivity: () => {},
      onOpenSettings: () => {},
      onClose: () => {},
    }),
  );
  assert.match(withoutUsage, /role="dialog"[^>]*aria-modal="true"/);
  assert.match(withoutUsage, /data-testid="mobile-more-sheet"/);
  assert.match(withoutUsage, /data-mobile-more-close="true"/);
  assert.doesNotMatch(withoutUsage, /data-mobile-more-item="usage"/);
  assert.match(
    withoutUsage,
    /class="mobile-more-sheet__item is-active"[^>]*data-mobile-more-item="extensions"[^>]*aria-current="page"/,
  );
  assert.match(withoutUsage, /data-mobile-more-item="settings"/);

  // With default BUILT_IN_ACTIVITIES (includes built-in `usage` from #96)
  const withUsage = renderToStaticMarkup(
    createElement(MobileMoreSheet, {
      open: true,
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'usage',
      onSelectActivity: () => {},
      onOpenSettings: () => {},
      onClose: () => {},
    }),
  );
  assert.match(
    withUsage,
    /class="mobile-more-sheet__item is-active"[^>]*data-mobile-more-item="usage"[^>]*aria-current="page"/,
  );
  assert.ok(
    withUsage.indexOf('data-mobile-more-item="usage"') <
      withUsage.indexOf('data-mobile-more-item="extensions"'),
    'Usage appears before Extensions in MobileMoreSheet',
  );
  assert.ok(
    withUsage.indexOf('data-mobile-more-item="extensions"') <
      withUsage.indexOf('data-mobile-more-item="settings"'),
    'Extensions appears before Settings in MobileMoreSheet',
  );

  // buildMobileMoreItems respects settingsOpen active highlight
  const items = buildMobileMoreItems(
    BUILT_IN_ACTIVITIES,
    'sessions',
    true,
    (key) => key,
  );
  assert.deepEqual(
    items.map((item) => [item.id, item.active]),
    [
      ['usage', false],
      ['extensions', false],
      ['workspaces', false],
      ['plan', false],
      ['schedules', false],
      ['recap', false],
      ['image-studio', false],
      ['models', false],
      ['meetings', false],
      ['settings', true],
    ],
  );
});

test('mobile CSS modules keep <= 650 lines, zero color literals, defined theme tokens, and safe-area rules', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const mobileCssFiles = [
    'components/22a-responsive-breakpoints.css',
    'components/22b-responsive-workbench.css',
    'components/39-mobile-sheet.css',
  ];

  for (const rel of mobileCssFiles) {
    const raw = fs.readFileSync(path.join(stylesDir, rel), 'utf8');
    const lines = raw.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must remain <= 650 lines (got ${lines})`);
    const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(clean),
      false,
      `${rel} must not contain hex color literals`,
    );
    assert.equal(
      /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
      false,
      `${rel} must not contain rgb/rgba/hsl/hsla color literals`,
    );
    const usedVars = [
      ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
    ];
    const undefinedVars = usedVars.filter(
      (name) =>
        !name.startsWith('--mobile-') &&
        !name.startsWith('--split-') &&
        !name.startsWith('--rail-width') &&
        !name.startsWith('--artifact-width') &&
        !definedVars.has(name),
    );
    assert.deepEqual(undefinedVars, [], `${rel} references undefined CSS variables`);
  }

  const sheetCss = fs.readFileSync(
    path.join(stylesDir, 'components/39-mobile-sheet.css'),
    'utf8',
  );
  assert.match(sheetCss, /var\(--mobile-vh,\s*100dvh\)/);
  assert.match(sheetCss, /data-mobile-keyboard="open"/);
  assert.match(sheetCss, /env\(safe-area-inset-bottom\)/);
  assert.match(sheetCss, /font-size:\s*16px/);
});

test('MobileMoreSheet, touch targets, keyboard inset, and zero overflow hold at 390px and 360px without desktop regression', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for mobile usability layout checks');
    return;
  }

  try {
    setLocale('en-US');
    const styles = loadCss(
      'theme.css',
      'components.css',
      'components/31-activity-shell.css',
    );

    const markup = renderToStaticMarkup(
      createElement(ActivityShell, {
        activities: BUILT_IN_ACTIVITIES,
        activeActivity: 'sessions',
        onSelectActivity: () => {},
        attentionCount: 2,
        inboxLabel: 'Approval inbox (2)',
        onOpenInbox: () => {},
        onOpenSettings: () => {},
        sessionsSurface: createElement(
          'div',
          { className: 'console' },
          createElement(
            'main',
            { className: 'workbench' },
            createElement(WorkspaceHeader, {
              title: 'Mobile workspace check',
              railCollapsed: false,
              onToggleRail: () => {},
              inspector: 'changes',
              inspectorOpen: false,
              onInspector: () => {},
            }),
            createElement(
              'div',
              { className: 'transcript-scroll' },
              createElement(
                'div',
                { className: 'transcript-body' },
                createElement('input', {
                  type: 'text',
                  className: 'test-text-input',
                  defaultValue: 'Check font size',
                }),
              ),
            ),
            createElement(
              'div',
              { className: 'composer-zone' },
              createElement(
                'div',
                { className: 'composer' },
                createElement('textarea', {
                  className: 'composer-input',
                  'aria-label': 'Message',
                }),
                createElement(
                  'div',
                  { className: 'composer-tools' },
                  createElement(
                    'button',
                    { type: 'button', className: 'icon-button' },
                    '+',
                  ),
                  createElement(
                    'span',
                    { className: 'composer-actions' },
                    createElement(
                      'button',
                      { type: 'button', className: 'icon-button icon-button--accent' },
                      'Send',
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
        overlays: createElement(MobileMoreSheet, {
          open: true,
          activities: BUILT_IN_ACTIVITIES,
          activeActivity: 'usage',
          onSelectActivity: () => {},
          onOpenSettings: () => {},
          onClose: () => {},
        }),
      }),
    );

    for (const viewport of [
      { width: 390, height: 844 },
      { width: 360, height: 800 },
    ]) {
      const page = await browser.newPage({ viewport });
      await page.setContent(`<style>${styles}</style>${markup}`);

      const metrics = await page.evaluate(`(() => {
        const readRects = (selector) =>
          Array.from(document.querySelectorAll(selector)).map((el) => {
            const r = el.getBoundingClientRect();
            return { w: r.width, h: r.height };
          });
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          tabs: readRects('.mobile-tab-bar__item'),
          sheetItems: readRects('.mobile-more-sheet__item'),
          sheetClose: readRects('.mobile-more-sheet__close'),
          headerRail: readRects('.workspace-header__rail'),
          composerBtns: readRects('.composer-tools button'),
          inputSizes: Array.from(
            document.querySelectorAll('input, textarea'),
          ).map((el) => Number.parseFloat(getComputedStyle(el).fontSize)),
        };
      })()`) as {
        overflow: boolean;
        tabs: Array<{ w: number; h: number }>;
        sheetItems: Array<{ w: number; h: number }>;
        sheetClose: Array<{ w: number; h: number }>;
        headerRail: Array<{ w: number; h: number }>;
        composerBtns: Array<{ w: number; h: number }>;
        inputSizes: number[];
      };

      assert.equal(metrics.overflow, false, `${viewport.width}px must not overflow`);
      assert.equal(metrics.tabs.length, 5);
      for (const box of [
        ...metrics.tabs,
        ...metrics.sheetClose,
        ...metrics.headerRail,
        ...metrics.composerBtns,
      ]) {
        assert.ok(
          box.w >= 44 && box.h >= 44,
          `${viewport.width}px touch target must be >= 44x44, got ${JSON.stringify(box)}`,
        );
      }
      assert.equal(metrics.sheetItems.length, 10);
      for (const item of metrics.sheetItems) {
        assert.ok(
          item.h >= 48,
          `${viewport.width}px More sheet row must be >= 48px, got ${JSON.stringify(item)}`,
        );
      }
      for (const size of metrics.inputSizes) {
        assert.ok(size >= 16, `${viewport.width}px input font-size must be >= 16px, got ${size}`);
      }

      // Soft keyboard state hides bottom tab bar and shrinks shell to --mobile-vh
      await page.evaluate(() => {
        document.documentElement.style.setProperty('--mobile-vh', '480px');
        document.documentElement.setAttribute('data-mobile-keyboard', 'open');
      });
      const kbState = await page.evaluate(() => ({
        shellHeight: Math.round(
          document.querySelector('.activity-shell')!.getBoundingClientRect().height,
        ),
        tabBarDisplay: getComputedStyle(document.querySelector('.mobile-tab-bar')!).display,
      }));
      assert.equal(kbState.shellHeight, 480);
      assert.equal(kbState.tabBarDisplay, 'none');

      await page.close();
    }

    // Desktop regression check: >= 768px hides both MobileTabBar and MobileMoreSheet
    const desktopPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await desktopPage.setContent(`<style>${styles}</style>${markup}`);
    assert.equal(await desktopPage.locator('.activity-bar').isVisible(), true);
    assert.equal(await desktopPage.locator('.mobile-tab-bar').isVisible(), false);
    assert.equal(await desktopPage.locator('[data-testid="mobile-more-sheet"]').isVisible(), false);
    await desktopPage.close();
  } finally {
    await browser.close();
  }
});
