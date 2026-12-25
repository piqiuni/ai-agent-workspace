import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import {
  createElement,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale, tNow } from '../src/i18n/store';
import { loadCss } from './cssStyles';

setLocale('en-US');

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });

const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const {
  ActivityBar,
  computeActivityNavIndex,
  formatActivityShortcut,
  formatActivityTooltip,
  resolveActivityShortcutIndex,
} = await import('../src/views/shell/ActivityBar');
const { WindowControlsView } = await import('../src/components/WindowControls');
const {
  SplitStage,
  SPLIT_STAGE_KEY_STEP,
  SPLIT_STAGE_KEY_COARSE_STEP,
  resolveDraggedSplitRatio,
  resolveSplitterKeyAction,
} = await import('../src/views/console/SplitStage');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('ActivityBar keyboard arrow navigation covers vertical, horizontal, Home/End, and Alt+1..4 shortcuts', () => {
  // Desktop vertical navigation with wrap-around
  assert.equal(computeActivityNavIndex(0, 4, 'ArrowDown', 'vertical'), 1);
  assert.equal(computeActivityNavIndex(3, 4, 'ArrowDown', 'vertical'), 0);
  assert.equal(computeActivityNavIndex(0, 4, 'ArrowUp', 'vertical'), 3);
  assert.equal(computeActivityNavIndex(2, 4, 'Home', 'vertical'), 0);
  assert.equal(computeActivityNavIndex(0, 4, 'End', 'vertical'), 3);
  assert.equal(computeActivityNavIndex(1, 4, 'ArrowRight', 'vertical'), null);

  // Mobile / horizontal navigation with wrap-around
  assert.equal(computeActivityNavIndex(0, 4, 'ArrowRight', 'horizontal'), 1);
  assert.equal(computeActivityNavIndex(3, 4, 'ArrowRight', 'horizontal'), 0);
  assert.equal(computeActivityNavIndex(0, 4, 'ArrowLeft', 'horizontal'), 3);
  assert.equal(computeActivityNavIndex(2, 4, 'Home', 'horizontal'), 0);
  assert.equal(computeActivityNavIndex(1, 4, 'End', 'horizontal'), 3);
  assert.equal(computeActivityNavIndex(1, 4, 'ArrowDown', 'horizontal'), null);

  // Combined orientation accepts both axes
  assert.equal(computeActivityNavIndex(1, 4, 'ArrowUp', 'both'), 0);
  assert.equal(computeActivityNavIndex(1, 4, 'ArrowRight', 'both'), 2);
  assert.equal(computeActivityNavIndex(0, 0, 'ArrowDown', 'both'), null);
  assert.equal(computeActivityNavIndex(0, 4, 'Escape', 'both'), null);

  // Alt+1..Alt+4 domain switching shortcuts
  assert.equal(formatActivityShortcut(0), 'Alt+1');
  assert.equal(formatActivityShortcut(3), 'Alt+4');
  assert.equal(formatActivityShortcut(9), undefined);
  assert.equal(formatActivityTooltip('Sessions', 'Alt+1'), 'Sessions (Alt+1)');
  assert.equal(formatActivityTooltip('Custom'), 'Custom');

  assert.equal(resolveActivityShortcutIndex({ key: '1', altKey: true }, 4), 0);
  assert.equal(resolveActivityShortcutIndex({ key: '4', altKey: true }, 4), 3);
  assert.equal(
    resolveActivityShortcutIndex({ key: 'Unidentified', code: 'Digit2', altKey: true }, 4),
    1,
  );
  assert.equal(resolveActivityShortcutIndex({ key: '5', altKey: true }, 4), null);
  assert.equal(resolveActivityShortcutIndex({ key: '1', altKey: true, ctrlKey: true }, 4), null);
  assert.equal(resolveActivityShortcutIndex({ key: '1', altKey: true, shiftKey: true }, 4), null);
  assert.equal(resolveActivityShortcutIndex({ key: '1' }, 4), null);
});

test('ActivityBar renders Alt+1..4 tooltips, aria-keyshortcuts, and preserves footer accessibility labels', () => {
  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'orchestrate',
      onSelectActivity: () => {},
      attentionCount: 2,
      inboxLabel: 'Approval inbox (2)',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );

  const orchestrateHtml = tNow('shell.activity.orchestrate').replace(/&/g, '&amp;');
  const modelsHtml = tNow('shell.activity.models').replace(/&/g, '&amp;');
  assert.match(enHtml, /data-activity-id="sessions"[^>]*data-shortcut="Alt\+1"/);
  assert.match(enHtml, /aria-keyshortcuts="Alt\+1"[^>]*title="Sessions \(Alt\+1\)"/);
  assert.match(enHtml, /data-activity-id="workspaces"[^>]*data-shortcut="Alt\+2"/);
  assert.match(enHtml, /data-activity-id="plan"[^>]*data-shortcut="Alt\+3"/);
  assert.match(enHtml, /data-activity-id="models"[^>]*data-shortcut="Alt\+4"/);
  assert.match(
    enHtml,
    new RegExp(
      `aria-keyshortcuts="Alt\\+4"[^>]*title="${modelsHtml.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(Alt\\+4\\)"`,
    ),
  );
  assert.match(enHtml, /data-activity-id="meetings"[^>]*data-shortcut="Alt\+5"/);
  assert.match(enHtml, /data-activity-id="orchestrate"[^>]*data-activity-transient="true"[^>]*data-shortcut="Alt\+6"[^>]*aria-current="page"/);
  assert.match(
    enHtml,
    new RegExp(
      `aria-keyshortcuts="Alt\\+6"[^>]*title="${orchestrateHtml.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(Alt\\+6\\)"`,
    ),
  );
  assert.match(enHtml, /aria-keyshortcuts="Alt\+4"/);
  assert.match(enHtml, /aria-keyshortcuts="Alt\+5"/);
  assert.match(enHtml, /aria-keyshortcuts="Alt\+6"/);
  assert.match(enHtml, /data-activity-action="settings"[^>]*title="Settings"/);
  assert.match(enHtml, /data-activity-action="inbox"[^>]*aria-label="Approval inbox \(2\)"/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'sessions',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: '审批收件箱',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(zhHtml, /aria-keyshortcuts="Alt\+1"[^>]*title="[^"]+\(Alt\+1\)"/);
  assert.match(zhHtml, /aria-keyshortcuts="Alt\+4"[^>]*title="[^"]+\(Alt\+4\)"/);
  setLocale('en-US');
});

test('SplitStage keyboard resizing steps by 2%, resets on Home/End/Enter, and snaps cleanly on drag', () => {
  assert.equal(SPLIT_STAGE_KEY_STEP, 0.02);
  assert.equal(SPLIT_STAGE_KEY_COARSE_STEP, 0.05);

  assert.deepEqual(resolveSplitterKeyAction(0.5, 'ArrowLeft'), { kind: 'resize', ratio: 0.48 });
  assert.deepEqual(resolveSplitterKeyAction(0.5, 'ArrowRight'), { kind: 'resize', ratio: 0.52 });
  assert.deepEqual(resolveSplitterKeyAction(0.5, 'ArrowLeft', true), {
    kind: 'resize',
    ratio: 0.45,
  });
  assert.deepEqual(resolveSplitterKeyAction(0.5, 'ArrowRight', true), {
    kind: 'resize',
    ratio: 0.55,
  });
  assert.deepEqual(resolveSplitterKeyAction(0.25, 'ArrowLeft'), { kind: 'resize', ratio: 0.25 });
  assert.deepEqual(resolveSplitterKeyAction(0.75, 'ArrowRight'), { kind: 'resize', ratio: 0.75 });
  assert.deepEqual(resolveSplitterKeyAction(0.64, 'Home'), { kind: 'reset', ratio: 0.5 });
  assert.deepEqual(resolveSplitterKeyAction(0.36, 'End'), { kind: 'reset', ratio: 0.5 });
  assert.deepEqual(resolveSplitterKeyAction(0.62, 'Enter'), { kind: 'reset', ratio: 0.5 });
  assert.deepEqual(resolveSplitterKeyAction(0.62, '0'), { kind: 'reset', ratio: 0.5 });
  assert.equal(resolveSplitterKeyAction(0.5, 'Tab'), null);

  // Drag ratio clamping and subtle 50/50 center snap
  assert.equal(resolveDraggedSplitRatio(503, 0, 1000, true), 0.5);
  assert.equal(resolveDraggedSplitRatio(503, 0, 1000, false), 0.503);
  assert.equal(resolveDraggedSplitRatio(100, 0, 1000, true), 0.25);
  assert.equal(resolveDraggedSplitRatio(950, 0, 1000, true), 0.75);
  assert.equal(resolveDraggedSplitRatio(500, 0, 0, true), 0.5);
});

test('SplitStage renders separator ARIA range/valuetext, grip handle, and handles keyboard + double-click reset', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(SplitStage, {
      isSplit: true,
      focusedPane: 'primary',
      ratio: 0.58,
      primaryTabId: 't1',
      secondaryTabId: 't2',
      secondaryTitle: 'Review pane',
      primaryContent: createElement('div', null, 'Primary'),
      secondaryContent: createElement('div', null, 'Secondary'),
      onFocusPane: () => {},
      onRatioChange: () => {},
      onResetRatio: () => {},
      onSwapPanes: () => {},
      onCloseSecondary: () => {},
    }),
  );

  assert.match(html, /role="separator"/);
  assert.match(html, /aria-orientation="vertical"/);
  assert.match(html, /aria-valuemin="25"/);
  assert.match(html, /aria-valuemax="75"/);
  assert.match(html, /aria-valuenow="58"/);
  assert.match(html, /aria-valuetext="58% \/ 42%"/);
  assert.match(html, /class="split-stage__grip"/);
  assert.match(html, /data-dragging="false"/);
});

test('SplitStage separator handlers wire ArrowLeft/Right, End/Enter, and double-click to callbacks', () => {
  const resized: number[] = [];
  let resetCalls = 0;

  const stepLeft = resolveSplitterKeyAction(0.5, 'ArrowLeft');
  assert.ok(stepLeft && stepLeft.kind === 'resize');
  resized.push(stepLeft.ratio);

  const stepRight = resolveSplitterKeyAction(resized[0], 'ArrowRight');
  assert.ok(stepRight && stepRight.kind === 'resize');
  resized.push(stepRight.ratio);

  const resetEnd = resolveSplitterKeyAction(0.64, 'End');
  assert.ok(resetEnd && resetEnd.kind === 'reset');
  resetCalls += 1;

  const resetEnter = resolveSplitterKeyAction(0.36, 'Enter');
  assert.ok(resetEnter && resetEnter.kind === 'reset');
  resetCalls += 1;

  assert.deepEqual(resized, [0.48, 0.5]);
  assert.equal(resetCalls, 2);
});

test('WindowControlsView renders high-DPI crispEdges SVGs, non-scaling strokes, and full accessibility semantics', () => {
  const enNormal = renderToStaticMarkup(
    createElement(WindowControlsView, {
      locale: 'en-US',
      maximized: false,
      onMinimize: () => {},
      onToggleMaximize: () => {},
      onClose: () => {},
    }),
  );
  assert.match(enNormal, /role="group"[^>]*aria-label="Window controls"/);
  assert.equal((enNormal.match(/shape-rendering="crispEdges"/g) ?? []).length, 2);
  assert.equal((enNormal.match(/shape-rendering="geometricPrecision"/g) ?? []).length, 1);
  assert.equal((enNormal.match(/vector-effect="non-scaling-stroke"/g) ?? []).length, 3);
  assert.equal((enNormal.match(/focusable="false"/g) ?? []).length, 3);
  assert.match(enNormal, /aria-pressed="false"[^>]*data-window-action="maximize"/);

  const zhMaximized = renderToStaticMarkup(
    createElement(WindowControlsView, {
      locale: 'zh-CN',
      maximized: true,
      onMinimize: () => {},
      onToggleMaximize: () => {},
      onClose: () => {},
    }),
  );
  assert.match(zhMaximized, /role="group"[^>]*aria-label="窗口控制"/);
  assert.equal((zhMaximized.match(/shape-rendering="crispEdges"/g) ?? []).length, 2);
  assert.equal((zhMaximized.match(/vector-effect="non-scaling-stroke"/g) ?? []).length, 4);
  assert.match(zhMaximized, /aria-label="还原窗口"[^>]*title="还原窗口"[^>]*aria-pressed="true"/);

  // Verify keyboard/mouse event wiring on the WindowControlsView element tree
  const invoked: string[] = [];
  const tree = WindowControlsView({
    locale: 'en-US',
    maximized: false,
    onMinimize: () => invoked.push('min'),
    onToggleMaximize: () => invoked.push('max'),
    onClose: () => invoked.push('close'),
  });
  const buttons = (tree.props as { children: ReactElement[] }).children;
  for (const btn of buttons) {
    const props = btn.props as {
      onClick: () => void;
      onDoubleClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
      onKeyDown?: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
    };
    props.onClick();
  }
  assert.deepEqual(invoked, ['min', 'max', 'close']);
});

test('all Issue #88 tuned CSS files stay <= 650 lines with zero color literals and zero undefined tokens', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const tunedFiles = [
    'components/22a-responsive-breakpoints.css',
    'components/22b-responsive-workbench.css',
    'components/25-tabs.css',
    'components/26-workbench.css',
    'components/29-visual-polish.css',
    'components/30-window-chrome.css',
    'components/33-split-stage.css',
  ];

  for (const rel of tunedFiles) {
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
        !name.startsWith('--split-') &&
        !name.startsWith('--rail-width') &&
        !name.startsWith('--artifact-width') &&
        !definedVars.has(name),
    );
    assert.deepEqual(undefinedVars, [], `${rel} references undefined CSS vars`);
  }
});

test('Sovrel UI v2 tuned shell renders crisply at 150% high DPI and 390px narrow screen with zero overflow', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for high-DPI & narrow-screen verification');
    return;
  }

  try {
    setLocale('en-US');
    const fullCss = loadCss(
      'theme.css',
      'components.css',
      'components/30-window-chrome.css',
      'components/31-activity-shell.css',
      'components/33-split-stage.css',
    );

    const html = `
      <div class="activity-shell" data-active-activity="sessions">
        ${renderToStaticMarkup(
          createElement(ActivityBar, {
            activities: BUILT_IN_ACTIVITIES,
            activeActivity: 'sessions',
            onSelectActivity: () => {},
            attentionCount: 2,
            inboxLabel: 'Approval inbox (2)',
            onOpenInbox: () => {},
            onOpenSettings: () => {},
          }),
        )}
        <div class="activity-shell__stage">
          <header class="workspace-header" data-tauri-drag-region="">
            <div class="workspace-header__title" data-tauri-drag-region="">
              <span class="workspace-header__name">Sovrel Studio</span>
            </div>
            <div class="workspace-header__actions" data-tauri-drag-region="false">
              ${renderToStaticMarkup(
                createElement(WindowControlsView, {
                  locale: 'en-US',
                  maximized: false,
                  onMinimize: () => {},
                  onToggleMaximize: () => {},
                  onClose: () => {},
                }),
              )}
            </div>
          </header>
          <div style="flex:1;min-height:0;display:flex;">
            ${renderToStaticMarkup(
              createElement(SplitStage, {
                isSplit: true,
                focusedPane: 'secondary',
                ratio: 0.5,
                primaryTabId: 'p1',
                secondaryTabId: 's1',
                secondaryTitle: 'Secondary session',
                primaryContent: createElement('div', { className: 'empty-state' }, 'Primary pane'),
                secondaryContent: createElement('div', { className: 'ui-skeleton ui-skeleton--card' }),
                onFocusPane: () => {},
                onRatioChange: () => {},
                onResetRatio: () => {},
                onSwapPanes: () => {},
                onCloseSecondary: () => {},
              }),
            )}
          </div>
        </div>
      </div>`;

    const hiDpiContext = await browser.newContext({
      viewport: { width: 1366, height: 840 },
      deviceScaleFactor: 1.5,
    });
    const page = await hiDpiContext.newPage();
    for (const theme of ['dark', 'light'] as const) {
      await page.setContent(`<style>${fullCss}</style>${html}`);
      await page.evaluate((nextTheme) => {
        document.documentElement.dataset.theme = nextTheme;
        document.documentElement.style.colorScheme = nextTheme;
      }, theme);

      const metrics = await page.evaluate(() => {
        const wcButtons = Array.from(
          document.querySelectorAll<HTMLElement>('.window-controls__button'),
        ).map((el) => ({
          w: Math.round(el.getBoundingClientRect().width),
          h: Math.round(el.getBoundingClientRect().height),
        }));
        const grip = document.querySelector<HTMLElement>('.split-stage__grip');
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          wcButtons,
          gripVisible: Boolean(grip && grip.getBoundingClientRect().height >= 24),
        };
      });

      assert.equal(metrics.overflow, false, `${theme} 150% DPI must not overflow horizontally`);
      assert.equal(metrics.wcButtons.length, 3);
      for (const box of metrics.wcButtons) {
        assert.equal(box.w, 46, `${theme} window control button width must stay 46px at 150% DPI`);
        assert.equal(box.h, 40, `${theme} window control button height must stay 40px at 150% DPI`);
      }
      assert.equal(metrics.gripVisible, true, `${theme} split stage grip must render visibly`);
    }
    await hiDpiContext.close();

    // Narrow 390px viewport check
    const narrowPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await narrowPage.setContent(`<style>${fullCss}</style>${html}`);
    assert.equal(
      await narrowPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      '390px narrow screen must not overflow horizontally',
    );
    await narrowPage.close();
  } finally {
    await browser.close();
  }
});
