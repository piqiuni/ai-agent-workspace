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
import type { KeyValueStore } from '../src/lib/desktop';
import { loadCss } from './cssStyles';

setLocale('en-US');

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });

const {
  SPLIT_PANE_DEFAULT_RATIO,
  SPLIT_PANE_MAX_RATIO,
  SPLIT_PANE_MIN_RATIO,
  SPLIT_PANE_MIN_WIDTH_PX,
  clampSplitRatio,
  computeKeyboardRatio,
  createSplitPaneState,
  loadSplitPaneGlobalRatio,
  loadSplitPaneRecord,
  reduceSplitPane,
  resolveFocusedTabId,
  resolveSplitViewport,
  saveSplitPaneRecord,
  splitPaneShortcut,
} = await import('../src/views/console/useConsoleSplitPane');
const { SplitStage, shouldFocusSecondaryPane } = await import(
  '../src/views/console/SplitStage'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const themeCssPath = path.resolve(here, '../src/styles/theme.css');
const splitCssPath = path.resolve(
  here,
  '../src/styles/components/33-split-stage.css',
);
const themeCss = fs.readFileSync(themeCssPath, 'utf8');
const splitCss = fs.readFileSync(splitCssPath, 'utf8');
const fullStyles = `${loadCss('theme.css', 'components.css')}\n${splitCss}`;

function createMemoryStorage(): KeyValueStore {
  const data = new Map<string, string>();
  return {
    getItem(key) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

function extractCssVarDefinitions(cssBlock: string): Set<string> {
  const names = new Set<string>();
  for (const match of cssBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    names.add(match[1]);
  }
  return names;
}

test('single-pane and 2-pane split state transitions enforce max 2 panes and clean toggle/close/swap', () => {
  const initial = createSplitPaneState({ primaryTabId: 'agent:h1:s1' });
  assert.equal(initial.primaryTabId, 'agent:h1:s1');
  assert.equal(initial.secondaryTabId, null);
  assert.equal(initial.focusedPane, 'primary');
  assert.equal(initial.ratio, SPLIT_PANE_DEFAULT_RATIO);
  assert.equal(resolveFocusedTabId(initial), 'agent:h1:s1');

  // Open secondary pane -> switches focus to secondary.
  const split = reduceSplitPane(initial, {
    type: 'openSecondary',
    tabId: 'agent:h1:s2',
  });
  assert.equal(split.primaryTabId, 'agent:h1:s1');
  assert.equal(split.secondaryTabId, 'agent:h1:s2');
  assert.equal(split.focusedPane, 'secondary');
  assert.equal(resolveFocusedTabId(split), 'agent:h1:s2');

  // Opening a third tab replaces secondary rather than adding a 3rd pane.
  const replaced = reduceSplitPane(split, {
    type: 'openSecondary',
    tabId: 'terminal:h1:s3',
  });
  assert.equal(replaced.primaryTabId, 'agent:h1:s1');
  assert.equal(replaced.secondaryTabId, 'terminal:h1:s3');
  assert.equal(replaced.focusedPane, 'secondary');

  // Swapping panes exchanges primary/secondary and preserves focus on the same logical tab.
  const swapped = reduceSplitPane(replaced, { type: 'swapPanes' });
  assert.equal(swapped.primaryTabId, 'terminal:h1:s3');
  assert.equal(swapped.secondaryTabId, 'agent:h1:s1');
  assert.equal(swapped.focusedPane, 'primary');
  assert.equal(resolveFocusedTabId(swapped), 'terminal:h1:s3');

  // toggleSplit on the active secondary tab closes split cleanly.
  const closedByTarget = reduceSplitPane(swapped, {
    type: 'toggleSplit',
    tabId: 'agent:h1:s1',
  });
  assert.equal(closedByTarget.primaryTabId, 'terminal:h1:s3');
  assert.equal(closedByTarget.secondaryTabId, null);
  assert.equal(closedByTarget.focusedPane, 'primary');

  // toggleSplit without explicit target picks another available tab when single-pane.
  const reopenedByShortcut = reduceSplitPane(closedByTarget, {
    type: 'toggleSplit',
    availableTabIds: ['terminal:h1:s3', 'agent:h1:s2'],
  });
  assert.equal(reopenedByShortcut.secondaryTabId, 'agent:h1:s2');
  assert.equal(reopenedByShortcut.focusedPane, 'secondary');

  // toggleSplit without target closes split when already open.
  const toggledOff = reduceSplitPane(reopenedByShortcut, {
    type: 'toggleSplit',
    availableTabIds: ['terminal:h1:s3', 'agent:h1:s2'],
  });
  assert.equal(toggledOff.secondaryTabId, null);
  assert.equal(toggledOff.focusedPane, 'primary');

  // closeSecondary on single-pane is an idempotent no-op.
  assert.equal(reduceSplitPane(toggledOff, { type: 'closeSecondary' }), toggledOff);
});

test('same-tab deduplication prevents primaryTabId === secondaryTabId across all transitions', () => {
  const constructed = createSplitPaneState({
    primaryTabId: 'agent:h1:s1',
    secondaryTabId: 'agent:h1:s1',
    focusedPane: 'secondary',
  });
  assert.equal(constructed.primaryTabId, 'agent:h1:s1');
  assert.equal(constructed.secondaryTabId, null);
  assert.equal(constructed.focusedPane, 'primary');

  const afterOpenSame = reduceSplitPane(constructed, {
    type: 'openSecondary',
    tabId: 'agent:h1:s1',
  });
  assert.equal(afterOpenSame.secondaryTabId, null);
  assert.equal(afterOpenSame.focusedPane, 'primary');

  const afterToggleSameSolo = reduceSplitPane(constructed, {
    type: 'toggleSplit',
    tabId: 'agent:h1:s1',
    availableTabIds: ['agent:h1:s1'],
  });
  assert.equal(afterToggleSameSolo.secondaryTabId, null);

  const twoPane = reduceSplitPane(constructed, {
    type: 'openSecondary',
    tabId: 'agent:h1:s2',
  });
  // Setting primary to the secondary tab collapses cleanly without duplication.
  const afterSetPrimaryToSecondary = reduceSplitPane(twoPane, {
    type: 'setPrimary',
    tabId: 'agent:h1:s2',
  });
  assert.equal(afterSetPrimaryToSecondary.primaryTabId, 'agent:h1:s2');
  assert.equal(afterSetPrimaryToSecondary.secondaryTabId, null);
  assert.equal(afterSetPrimaryToSecondary.focusedPane, 'primary');
});

test('handleTabClosed promotes secondary when primary closes and collapses cleanly when secondary closes', () => {
  const split = createSplitPaneState({
    primaryTabId: 'agent:h1:s1',
    secondaryTabId: 'agent:h1:s2',
    focusedPane: 'secondary',
  });

  // Closing primary promotes secondary -> primary and returns to single pane.
  const afterPrimaryClosed = reduceSplitPane(split, {
    type: 'handleTabClosed',
    tabId: 'agent:h1:s1',
  });
  assert.equal(afterPrimaryClosed.primaryTabId, 'agent:h1:s2');
  assert.equal(afterPrimaryClosed.secondaryTabId, null);
  assert.equal(afterPrimaryClosed.focusedPane, 'primary');
  assert.equal(resolveFocusedTabId(afterPrimaryClosed), 'agent:h1:s2');

  // Closing secondary smoothly returns to single pane with primary focused.
  const afterSecondaryClosed = reduceSplitPane(split, {
    type: 'handleTabClosed',
    tabId: 'agent:h1:s2',
  });
  assert.equal(afterSecondaryClosed.primaryTabId, 'agent:h1:s1');
  assert.equal(afterSecondaryClosed.secondaryTabId, null);
  assert.equal(afterSecondaryClosed.focusedPane, 'primary');
  assert.equal(resolveFocusedTabId(afterSecondaryClosed), 'agent:h1:s1');

  // Closing an unrelated tab leaves state unchanged.
  assert.equal(
    reduceSplitPane(split, { type: 'handleTabClosed', tabId: 'agent:h1:other' }),
    split,
  );

  // Closing primary in single-pane mode uses fallbackPrimaryTabId if provided.
  const single = createSplitPaneState({ primaryTabId: 'agent:h1:s1' });
  const afterSingleClosed = reduceSplitPane(single, {
    type: 'handleTabClosed',
    tabId: 'agent:h1:s1',
    fallbackPrimaryTabId: 'agent:h1:s3',
  });
  assert.equal(afterSingleClosed.primaryTabId, 'agent:h1:s3');
  assert.equal(afterSingleClosed.secondaryTabId, null);
});

test('focusPane and selectTab drive focusedTabId for right-hand Inspector synchronization', () => {
  const split = createSplitPaneState({
    primaryTabId: 'agent:h1:s1',
    secondaryTabId: 'agent:h1:s2',
    focusedPane: 'primary',
  });
  assert.equal(resolveFocusedTabId(split), 'agent:h1:s1');

  const focusSecondary = reduceSplitPane(split, {
    type: 'focusPane',
    pane: 'secondary',
  });
  assert.equal(focusSecondary.focusedPane, 'secondary');
  assert.equal(resolveFocusedTabId(focusSecondary), 'agent:h1:s2');

  const focusPrimary = reduceSplitPane(focusSecondary, {
    type: 'focusPane',
    pane: 'primary',
  });
  assert.equal(focusPrimary.focusedPane, 'primary');
  assert.equal(resolveFocusedTabId(focusPrimary), 'agent:h1:s1');

  // Clicking a tab already displayed in secondary focuses secondary without replacing primary.
  const selectExistingSecondary = reduceSplitPane(focusPrimary, {
    type: 'selectTab',
    tabId: 'agent:h1:s2',
  });
  assert.equal(selectExistingSecondary.primaryTabId, 'agent:h1:s1');
  assert.equal(selectExistingSecondary.secondaryTabId, 'agent:h1:s2');
  assert.equal(selectExistingSecondary.focusedPane, 'secondary');
  assert.equal(resolveFocusedTabId(selectExistingSecondary), 'agent:h1:s2');

  // Clicking a third tab while secondary is focused replaces secondary and keeps primary intact.
  const selectThirdInSecondary = reduceSplitPane(selectExistingSecondary, {
    type: 'selectTab',
    tabId: 'agent:h1:s3',
  });
  assert.equal(selectThirdInSecondary.primaryTabId, 'agent:h1:s1');
  assert.equal(selectThirdInSecondary.secondaryTabId, 'agent:h1:s3');
  assert.equal(resolveFocusedTabId(selectThirdInSecondary), 'agent:h1:s3');

  // Focusing secondary when single-pane stays on primary.
  const single = createSplitPaneState({ primaryTabId: 'agent:h1:s1' });
  const attempted = reduceSplitPane(single, { type: 'focusPane', pane: 'secondary' });
  assert.equal(attempted.focusedPane, 'primary');
  assert.equal(resolveFocusedTabId(attempted), 'agent:h1:s1');
});

test('Ctrl+\\ and Cmd+\\ shortcuts toggle split and are suppressed while a modal is open', () => {
  assert.equal(
    splitPaneShortcut({ key: '\\', ctrlKey: true }),
    'toggle-split',
    'Ctrl+\\ triggers split toggle',
  );
  assert.equal(
    splitPaneShortcut({ key: '\\', metaKey: true }),
    'toggle-split',
    'macOS Cmd+\\ triggers split toggle',
  );
  assert.equal(
    splitPaneShortcut({ key: 'Unidentified', code: 'Backslash', ctrlKey: true }),
    'toggle-split',
    'physical Backslash code works across IME/non-US layouts',
  );
  assert.equal(
    splitPaneShortcut({ key: '\\', ctrlKey: true, modalOpen: true }),
    null,
    'modalOpen suppresses Ctrl+\\',
  );
  assert.equal(
    splitPaneShortcut({ key: '\\', metaKey: true, modalOpen: true }),
    null,
    'modalOpen suppresses Cmd+\\',
  );
  assert.equal(
    splitPaneShortcut({ key: '\\', ctrlKey: true, shiftKey: true }),
    null,
    'Shift modifier does not match Ctrl+\\',
  );
  assert.equal(
    splitPaneShortcut({ key: '\\', ctrlKey: true, altKey: true }),
    null,
    'Alt modifier does not match Ctrl+\\',
  );
  assert.equal(
    splitPaneShortcut({ key: '\\' }),
    null,
    'bare backslash does not toggle split',
  );
});

test('workspace persistence restores valid secondary per workspace and clears stale or missing ones', () => {
  const storage = createMemoryStorage();
  const wsA = 'host-1::/repo/a';
  const wsB = 'host-1::/repo/b';

  saveSplitPaneRecord(
    wsA,
    { ratio: 0.62, secondaryTabId: 'agent:host-1:a2', focusedPane: 'secondary' },
    { userId: 'u1', storage },
  );

  // Switching to workspace B (no saved record) clears secondary and inherits global ratio.
  const loadedB = loadSplitPaneRecord(wsB, { userId: 'u1', storage });
  assert.equal(loadedB, null);
  const globalRatio = loadSplitPaneGlobalRatio({ userId: 'u1', storage });
  assert.equal(globalRatio, 0.62);

  const stateB = reduceSplitPane(
    createSplitPaneState({
      workspaceKey: wsA,
      primaryTabId: 'agent:host-1:a1',
      secondaryTabId: 'agent:host-1:a2',
      ratio: 0.62,
    }),
    {
      type: 'restoreWorkspace',
      workspaceKey: wsB,
      primaryTabId: 'agent:host-1:b1',
      record: loadedB,
      fallbackRatio: globalRatio,
      availableTabIds: ['agent:host-1:b1', 'agent:host-1:b2'],
    },
  );
  assert.equal(stateB.workspaceKey, wsB);
  assert.equal(stateB.primaryTabId, 'agent:host-1:b1');
  assert.equal(stateB.secondaryTabId, null);
  assert.equal(stateB.focusedPane, 'primary');
  assert.equal(stateB.ratio, 0.62);

  // Returning to workspace A restores secondary & focus when tab is still open.
  const loadedA = loadSplitPaneRecord(wsA, { userId: 'u1', storage });
  const restoredA = reduceSplitPane(stateB, {
    type: 'restoreWorkspace',
    workspaceKey: wsA,
    primaryTabId: 'agent:host-1:a1',
    record: loadedA,
    availableTabIds: ['agent:host-1:a1', 'agent:host-1:a2'],
  });
  assert.equal(restoredA.secondaryTabId, 'agent:host-1:a2');
  assert.equal(restoredA.focusedPane, 'secondary');
  assert.equal(restoredA.ratio, 0.62);

  // If saved secondary tab no longer exists in availableTabIds, clear secondary safely.
  const restoredStaleA = reduceSplitPane(stateB, {
    type: 'restoreWorkspace',
    workspaceKey: wsA,
    primaryTabId: 'agent:host-1:a1',
    record: loadedA,
    availableTabIds: ['agent:host-1:a1'],
  });
  assert.equal(restoredStaleA.secondaryTabId, null);
  assert.equal(restoredStaleA.focusedPane, 'primary');
});

test('ratio clamping and keyboard stepping stay strictly within 0.25..0.75 and reset to 0.5', () => {
  assert.equal(clampSplitRatio(0.1), SPLIT_PANE_MIN_RATIO);
  assert.equal(clampSplitRatio(-5), SPLIT_PANE_MIN_RATIO);
  assert.equal(clampSplitRatio(0.95), SPLIT_PANE_MAX_RATIO);
  assert.equal(clampSplitRatio(Number.NaN), SPLIT_PANE_DEFAULT_RATIO);
  assert.equal(clampSplitRatio(Number.POSITIVE_INFINITY), SPLIT_PANE_DEFAULT_RATIO);
  assert.equal(clampSplitRatio(0.42), 0.42);

  assert.equal(computeKeyboardRatio(0.5, 'ArrowLeft'), 0.45);
  assert.equal(computeKeyboardRatio(0.5, 'ArrowRight'), 0.55);
  assert.equal(computeKeyboardRatio(0.5, 'ArrowLeft', true), 0.48);
  assert.equal(computeKeyboardRatio(0.25, 'ArrowLeft'), 0.25);
  assert.equal(computeKeyboardRatio(0.75, 'ArrowRight'), 0.75);
  assert.equal(computeKeyboardRatio(0.68, 'Home'), 0.5);
  assert.equal(computeKeyboardRatio(0.32, '0'), 0.5);
  assert.equal(computeKeyboardRatio(0.5, 'Escape'), null);

  let state = createSplitPaneState({
    primaryTabId: 'agent:h1:s1',
    secondaryTabId: 'agent:h1:s2',
  });
  state = reduceSplitPane(state, { type: 'setRatio', ratio: 0.99 });
  assert.equal(state.ratio, 0.75);
  state = reduceSplitPane(state, { type: 'nudgeRatio', delta: -1 });
  assert.equal(state.ratio, 0.25);
  state = reduceSplitPane(state, { type: 'resetRatio' });
  assert.equal(state.ratio, 0.5);
});

test('viewport <1100px auto-degrades to single focused pane and restores smoothly at >=1100px', () => {
  const split = createSplitPaneState({
    primaryTabId: 'agent:h1:s1',
    secondaryTabId: 'agent:h1:s2',
    focusedPane: 'secondary',
    ratio: 0.58,
  });

  const narrow = resolveSplitViewport(split, SPLIT_PANE_MIN_WIDTH_PX - 1);
  assert.equal(narrow.canSplit, false);
  assert.equal(narrow.isSplitRequested, true);
  assert.equal(narrow.isSplit, false);
  assert.equal(narrow.degraded, true);
  assert.equal(narrow.visiblePane, 'secondary');
  assert.equal(narrow.focusedTabId, 'agent:h1:s2');

  const wide = resolveSplitViewport(split, SPLIT_PANE_MIN_WIDTH_PX);
  assert.equal(wide.canSplit, true);
  assert.equal(wide.isSplitRequested, true);
  assert.equal(wide.isSplit, true);
  assert.equal(wide.degraded, false);
  assert.equal(wide.visiblePane, 'both');
  assert.equal(wide.focusedTabId, 'agent:h1:s2');
});

test('SplitStage renders single-pane, 2-pane splitter/header, and bilingual zh-CN / en-US copy', () => {
  const noopProps = {
    onFocusPane: () => {},
    onRatioChange: () => {},
    onResetRatio: () => {},
    onSwapPanes: () => {},
    onCloseSecondary: () => {},
  };

  setLocale('en-US');
  const singleMarkup = renderToStaticMarkup(
    createElement(SplitStage, {
      isSplit: false,
      focusedPane: 'primary',
      ratio: 0.5,
      primaryTabId: 'agent:h1:s1',
      primaryContent: createElement('div', { 'data-testid': 'primary-body' }, 'Primary'),
      ...noopProps,
    }),
  );
  assert.match(singleMarkup, /data-split-mode="single"/);
  assert.doesNotMatch(singleMarkup, /role="separator"/);
  assert.doesNotMatch(singleMarkup, /split-stage__secondary-head/);

  const splitEnMarkup = renderToStaticMarkup(
    createElement(SplitStage, {
      isSplit: true,
      focusedPane: 'secondary',
      ratio: 0.6,
      primaryTabId: 'agent:h1:s1',
      secondaryTabId: 'agent:h1:s2',
      secondaryTitle: 'Diff review',
      primaryContent: createElement('div', null, 'Primary'),
      secondaryContent: createElement('div', null, 'Secondary'),
      ...noopProps,
    }),
  );
  assert.match(splitEnMarkup, /data-split-mode="split"/);
  assert.match(splitEnMarkup, /role="separator"/);
  assert.match(splitEnMarkup, /aria-valuemin="25"/);
  assert.match(splitEnMarkup, /aria-valuemax="75"/);
  assert.match(splitEnMarkup, /aria-valuenow="60"/);
  assert.match(splitEnMarkup, /data-pane="secondary"[^>]*data-focused="true"/);
  assert.match(splitEnMarkup, /aria-label="Swap panes"/);
  assert.match(splitEnMarkup, /aria-label="Close split pane"/);
  assert.match(splitEnMarkup, /class="split-stage__focus-badge">Focused</);
  assert.match(splitEnMarkup, /Diff review/);

  setLocale('zh-CN');
  const splitZhMarkup = renderToStaticMarkup(
    createElement(SplitStage, {
      isSplit: true,
      focusedPane: 'secondary',
      ratio: 0.5,
      primaryTabId: 'agent:h1:s1',
      secondaryTabId: 'agent:h1:s2',
      secondaryTitle: '审阅会话',
      primaryContent: createElement('div', null, 'Primary'),
      secondaryContent: createElement('div', null, 'Secondary'),
      ...noopProps,
    }),
  );
  assert.match(splitZhMarkup, /aria-label="互换左右分栏"/);
  assert.match(splitZhMarkup, /aria-label="关闭副屏"/);
  assert.match(splitZhMarkup, /class="split-stage__focus-badge">当前焦点</);
  setLocale('en-US');

  // Secondary action clicks (Swap / Close) skip pane focus capture to avoid Inspector flicker.
  assert.equal(
    shouldFocusSecondaryPane({
      closest: (selector: string) =>
        selector === '.split-stage__secondary-actions' ? {} : null,
    } as unknown as EventTarget),
    false,
  );
  assert.equal(
    shouldFocusSecondaryPane({
      closest: () => null,
    } as unknown as EventTarget),
    true,
  );
  assert.equal(shouldFocusSecondaryPane(null), true);
});

test('33-split-stage.css uses zero color literals and zero undefined theme.css variables', () => {
  const withoutComments = splitCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b/.test(withoutComments),
    false,
    '33-split-stage.css must not contain hex color literals',
  );
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(withoutComments),
    false,
    '33-split-stage.css must not contain rgb()/rgba()/hsl() literals',
  );

  const darkBlockMatch = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/);
  const lightBlockMatch = themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/);
  assert.ok(darkBlockMatch, 'theme.css must define :root dark tokens');
  assert.ok(lightBlockMatch, 'theme.css must define :root[data-theme="light"] tokens');

  const darkVars = extractCssVarDefinitions(darkBlockMatch[1]);
  // Light theme inherits non-color layout/typography/motion tokens from :root.
  const lightEffectiveVars = new Set([
    ...darkVars,
    ...extractCssVarDefinitions(lightBlockMatch[1]),
  ]);

  const referencedVars = new Set<string>();
  for (const match of withoutComments.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    const varName = match[1];
    if (varName.startsWith('--split-')) continue;
    referencedVars.add(varName);
  }
  assert.ok(referencedVars.size > 0, '33-split-stage.css must reference theme.css variables');

  for (const varName of referencedVars) {
    assert.ok(
      darkVars.has(varName),
      `33-split-stage.css references undefined CSS variable ${varName} (missing from :root in theme.css)`,
    );
    assert.ok(
      lightEffectiveVars.has(varName),
      `33-split-stage.css variable ${varName} must resolve in light theme`,
    );
  }
});

test('SplitStage renders 2 panes with 28px secondary bar at 1440px and collapses cleanly below 1100px', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for the SplitStage layout fixture');
    return;
  }

  try {
    setLocale('en-US');
    const html = renderToStaticMarkup(
      createElement(SplitStage, {
        isSplit: true,
        focusedPane: 'secondary',
        ratio: 0.55,
        primaryTabId: 'agent:h1:s1',
        secondaryTabId: 'agent:h1:s2',
        secondaryTitle: 'Terminal logs',
        primaryContent: createElement('div', { className: 'transcript-body' }, 'Primary transcript'),
        secondaryContent: createElement('div', { className: 'transcript-body' }, 'Secondary terminal'),
        onFocusPane: () => {},
        onRatioChange: () => {},
        onResetRatio: () => {},
        onSwapPanes: () => {},
        onCloseSecondary: () => {},
      }),
    );

    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>${fullStyles}</style><div style="height:100dvh;display:flex">${html}</div>`);

    const primaryRect = await page
      .locator('.split-stage__pane--primary')
      .evaluate((el) => el.getBoundingClientRect());
    const secondaryRect = await page
      .locator('.split-stage__pane--secondary')
      .evaluate((el) => el.getBoundingClientRect());
    const headerRect = await page
      .locator('.split-stage__secondary-head')
      .evaluate((el) => el.getBoundingClientRect());

    assert.ok(primaryRect.width > 700, `expected primary width > 700px, got ${primaryRect.width}`);
    assert.ok(secondaryRect.width > 550, `expected secondary width > 550px, got ${secondaryRect.width}`);
    assert.equal(Math.round(headerRect.height), 28, 'secondary mini header must be 28px tall');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      '1440px split stage must not overflow horizontally',
    );

    // Narrow <1100px: CSS auto-collapses unfocused primary and hides splitter.
    await page.setViewportSize({ width: 1000, height: 800 });
    assert.equal(
      await page.locator('.split-stage__splitter').isVisible(),
      false,
      'splitter must hide below 1100px',
    );
    assert.equal(
      await page.locator('.split-stage__pane--primary').isVisible(),
      false,
      'unfocused pane must hide below 1100px',
    );
    assert.equal(
      await page.locator('.split-stage__pane--secondary').isVisible(),
      true,
      'focused pane must remain visible below 1100px',
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      '1000px degraded stage must not overflow horizontally',
    );
  } finally {
    await browser.close();
  }
});
