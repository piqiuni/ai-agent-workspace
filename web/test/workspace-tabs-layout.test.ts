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
import { loadCss } from './cssStyles';

setLocale('en-US');

import type { SessionSummary } from '../src/lib/api';
import {
  emptyWorkspaceTabsState,
  parseWorkspaceTabs,
  reduceWorkspaceTabs,
  serializeWorkspaceTabs,
  workspaceTabShortcut,
} from '../src/lib/workspaceTabs';
import { filterHistorySessions, type HistorySessionItem } from '../src/components/WorkspaceHistoryMenu';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');
const { WorkspaceTabBar } = await import('../src/components/WorkspaceTabBar');
const { WorkspaceHistoryMenu } = await import('../src/components/WorkspaceHistoryMenu');

const styles = loadCss('theme.css', 'components.css', 'components/32-paseo-nav.css');

const items = Array.from({ length: 6 }, (_, index) => ({
  id: `agent:host:${index}`,
  kind: (index === 1 ? 'terminal' : index === 2 ? 'service' : 'agent') as
    | 'agent'
    | 'terminal'
    | 'service',
  title:
    index === 0
      ? 'A deliberately long active session title that must ellipsize'
      : `Workspace tab ${index + 1}`,
  running: index === 3,
  approval: index === 4,
  dormant: index === 5,
  hostId: 'host-a',
  session: makeHistoryItem(index).session,
}));

function makeHistoryItem(index: number, archived = false): HistorySessionItem {
  const session: SessionSummary = {
    id: `session-${index}`,
    hostId: 'host-a',
    title: archived ? `Archived session ${index}` : `Workspace session ${index}`,
    cwd: '/work/alpha',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: Date.now() - index * 60_000,
    createdAt: Date.now() - index * 120_000,
    status: index === 0 ? 'running' : 'idle',
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'hub-owned',
    provider: index % 3 === 0 ? 'agy' : 'codex',
    archived,
  };
  return { hostId: 'host-a', hostName: 'Studio host', session };
}

function renderTabs(
  compact = false,
  options: {
    withSplit?: boolean;
    openHistory?: boolean;
    historyTab?: 'active' | 'archived';
    embedded?: boolean;
  } = {},
) {
  const activeHistory = Array.from({ length: 24 }, (_, idx) => makeHistoryItem(idx, false));
  const inheritedArchived = makeHistoryItem(99, true);
  inheritedArchived.session.archivedBy = [
    {
      identityKey: 'conversation:v1:["codex","default","host-a","parent"]',
      providerId: 'codex',
      hostId: 'host-a',
      nativeId: 'parent',
    },
  ];
  const archivedHistory = [makeHistoryItem(50, true), inheritedArchived];

  const historyMenu = createElement(WorkspaceHistoryMenu, {
    workspaceName: 'Project alpha',
    workspaceKey: 'host-a::/work/alpha',
    activeSessions: activeHistory,
    archivedSessions: archivedHistory,
    openSessionKeys: new Set(['host-a:session-0']),
    activeSessionKey: 'host-a:session-0',
    unread: new Set(['host-a:session-1']),
    defaultOpen: options.openHistory === true,
    defaultTab: options.historyTab ?? 'active',
    onSelectSession: () => {},
    onToggleArchive: () => {},
  });

  const tabBar = createElement(WorkspaceTabBar, {
    items,
    activeId: items[0].id,
    compact,
    onSelect: () => {},
    onClose: () => {},
    onNewSession: () => {},
    onOpenTerminal: () => {},
    historyMenu,
    ...(options.withSplit
      ? { secondaryTabId: items[1].id, onSplitTab: () => {} }
      : {}),
  });

  return renderToStaticMarkup(
    createElement(
      'div',
      { className: 'workbench' },
      createElement(WorkspaceHeader, {
        title: 'Project alpha',
        railCollapsed: false,
        onToggleRail: () => {},
        inspector: 'changes',
        onInspector: () => {},
        contextLabel: 'Studio host',
        tabs: options.embedded ? tabBar : undefined,
      }),
      options.embedded ? null : tabBar,
    ),
  );
}

test('workspace header, tab strip, optional split slot, and history menu hold their layout', async (context) => {
  const markup = renderTabs();
  assert.match(markup, /agent-badge--agy[^>]*>AGY</);
  assert.match(markup, /agent-badge--codex[^>]*>Codex</);
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for the workspace tab layout fixture');
    return;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>${styles}</style>${markup}`);

    assert.equal(
      await page.locator('.workspace-header').evaluate((el) => el.getBoundingClientRect().height),
      40,
    );
    assert.equal(
      await page.locator('.workspace-tabs').evaluate((el) => el.getBoundingClientRect().height),
      36,
    );
    assert.equal(await page.locator('.workspace-tab').count(), items.length);
    assert.equal(
      await page.locator('.workspace-tab__split').count(),
      0,
      'split controls stay absent when onSplitTab is not provided',
    );
    assert.equal(
      await page.locator('[data-workspace-history-trigger="true"]').count(),
      1,
      'history dropdown trigger lives on the right side of the tab bar',
    );

    await page.setContent(
      `<style>${styles}</style>${renderTabs(false, { embedded: true })}`,
    );
    assert.match(
      await page.locator('.workspace-header__tabs').evaluate((element) => element.outerHTML),
      /data-tauri-drag-region="false"/,
    );
    assert.equal(await page.locator('.workspace-tabs').count(), 1);
    assert.equal(
      await page.locator('.workspace-header__tabs .workspace-tabs').evaluate(
        (element) => element.getBoundingClientRect().height,
      ),
      40,
    );
    assert.equal(
      await page.locator('.workspace-header__context').innerText(),
      'Studio host',
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'the combined desktop header fits at 1440px',
    );
    await page.setViewportSize({ width: 1024, height: 900 });
    for (const width of [1440, 1024, 680]) {
      await page.setViewportSize({ width: Math.max(1024, width), height: 900 });
      await page.locator('.workbench').evaluate((el, size) => {
        (el as HTMLElement).style.width = `${size}px`;
      }, width);
      const hits = await page.locator('.workspace-tabs__actions button').evaluateAll((buttons) =>
        buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }),
      );
      assert.deepEqual(hits, [true, true, true], `history, new and terminal reachable at ${width}`);
    }
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'the combined desktop header fits at 1024px',
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.setContent(`<style>${styles}</style>${renderTabs(false, { embedded: true, openHistory: true })}`);
    assert.ok(await page.locator('.workspace-history__row').first().evaluate((row) => {
      const rect = row.getBoundingClientRect();
      return row.contains(document.elementFromPoint(rect.x + 20, rect.y + rect.height / 2));
    }), 'embedded history remains interactive outside the 40px header');
    await page.setContent(`<style>${styles}</style>${markup}`);

    const strip = await page.locator('.workspace-tabs__scroll').evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        overflowX: style.overflowX,
        height: el.getBoundingClientRect().height,
        scrollHeight: el.scrollHeight,
      };
    });
    assert.equal(strip.overflowX, 'auto', 'tabs scroll horizontally instead of wrapping');
    assert.ok(strip.height <= 36, 'the tab strip never grows vertically');
    assert.ok(strip.scrollHeight <= 36, 'tab rows stay on one line');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      '1440px tabs do not widen the document',
    );
    assert.equal(
      await page
        .locator('.workspace-tab__title')
        .first()
        .evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            lines: el.getClientRects().length,
            overflow: style.overflow,
            whiteSpace: style.whiteSpace,
          };
        })
        .then((value) => value.lines === 1 && value.overflow === 'hidden' && value.whiteSpace === 'nowrap'),
      true,
      'tab titles stay on one ellipsized line',
    );
    assert.equal(
      await page
        .locator('.workspace-tab.is-active .workspace-tab__close')
        .evaluate((el) => getComputedStyle(el).opacity),
      '1',
      'the active tab exposes its close control',
    );
    assert.equal(
      await page
        .locator('.workspace-tab:not(.is-active) .workspace-tab__close')
        .first()
        .evaluate((el) => getComputedStyle(el).opacity),
      '0',
      'inactive close controls stay out of the way until hover',
    );

    // Optional #42 split trigger props render only on non-dormant agent/terminal tabs.
    await page.setContent(`<style>${styles}</style>${renderTabs(false, { withSplit: true })}`);
    assert.equal(
      await page.locator('.workspace-tab__split').count(),
      4,
      'only live agent and terminal tabs render the optional split button',
    );
    assert.equal(
      await page.locator('.workspace-tab.is-secondary[data-split-secondary="true"]').count(),
      1,
      'secondaryTabId marks the split target tab',
    );

    // History popover renders 24 active sessions cleanly with archive actions.
    await page.setContent(`<style>${styles}</style>${renderTabs(false, { openHistory: true })}`);
    assert.equal(await page.locator('.workspace-history__row').count(), 24);
    assert.equal(await page.locator('.workspace-history__open-tag').count(), 1);
    assert.equal(await page.locator('.workspace-history__archive').count(), 24);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'open history popover does not overflow horizontally at 1440px',
    );

    // Archived tab inside History popover preserves inherited archive lock.
    await page.setContent(
      `<style>${styles}</style>${renderTabs(false, { openHistory: true, historyTab: 'archived' })}`,
    );
    assert.equal(await page.locator('.workspace-history__row[data-archived="true"]').count(), 2);
    const inheritedArchiveButton = page.locator('.workspace-history__archive--inherited');
    assert.equal(await inheritedArchiveButton.count(), 1);
    assert.equal(await inheritedArchiveButton.isDisabled(), true);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.setContent(`<style>${styles}</style>${renderTabs(true)}`);
    assert.equal(await page.locator('.workspace-tabs__trigger').isVisible(), true);
    assert.match(await page.locator('.workspace-tabs__trigger').innerText(), /6 open/);
    assert.equal(await page.locator('.workspace-tab').count(), 0);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      '390px compact tabs do not overflow horizontally',
    );

    await page.setContent(`<style>${styles}</style>${renderTabs(true, { openHistory: true })}`);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      '390px open history popover stays inside viewport',
    );

    const menu = renderToStaticMarkup(
      createElement(
        'div',
        { className: 'workspace-tab-menu' },
        items.map((item) =>
          createElement(
            'div',
            { className: 'workspace-tab-menu__row', key: item.id },
            createElement(
              'button',
              { className: 'workspace-tab-menu__main', title: item.title },
              createElement('span', { className: 'workspace-tab-menu__title' }, item.title),
            ),
            createElement('button', {
              className: 'workspace-tab-menu__close',
              title: `Close ${item.title}`,
            }),
          ),
        ),
      ),
    );
    await page.setContent(`<style>${styles}</style>${menu}`);
    const heights = await page
      .locator('.workspace-tab-menu__main')
      .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
    assert.ok(heights.length === items.length && heights.every((height) => height === 44));
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
      'compact tab menu stays inside 390px',
    );

    fs.mkdirSync('.artifacts/issue-328', { recursive: true });
    for (const theme of ['light', 'dark']) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.setViewportSize({ width: 1440, height: 260 });
      await page.setContent(
        `<style>${styles}</style>${renderTabs(false, { embedded: true })}`,
      );
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await page.screenshot({
        path: `.artifacts/issue-328/session-header-1440-${theme}.png`,
      });

      for (const width of [640, 768, 900, 1023]) {
        await page.setViewportSize({ width, height: 260 });
        await page.setContent(`<style>${styles}</style>${renderTabs(true)}`);
        await page.evaluate((value) => {
          document.documentElement.dataset.theme = value;
        }, theme);
        assert.equal(await page.locator('.workspace-header__tabs').count(), 0);
        assert.equal(await page.locator('.workspace-tabs--compact').count(), 1);
        assert.equal(await page.locator('.workspace-tabs__trigger').isVisible(), true);
        assert.ok(
          await page.locator('.workspace-header__name').evaluate(
            (element) => element.getBoundingClientRect().width,
          ) > 40,
        );
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          true,
          `the compact session header fits at ${width}px`,
        );
        if (width === 640) {
          await page.screenshot({
            path: `.artifacts/issue-328/session-header-640-${theme}.png`,
          });
        }
      }

      await page.setViewportSize({ width: 390, height: 260 });
      await page.setContent(`<style>${styles}</style>${renderTabs(true)}`);
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      assert.equal(await page.locator('.workspace-header__tabs').count(), 0);
      assert.equal(await page.locator('.workspace-tabs').count(), 1);
      assert.equal(await page.locator('.workspace-header__context').isVisible(), false);
      assert.ok(
        await page.locator('.workspace-header__name').evaluate(
          (element) => element.getBoundingClientRect().width,
        ) > 40,
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        'the narrow session header stays inside 390px',
      );
      await page.screenshot({
        path: `.artifacts/issue-328/session-header-390-${theme}.png`,
      });
    }
  } finally {
    await browser.close();
  }
});

test('history search filter matches title, id, and provider across 25+ sessions', () => {
  const list = Array.from({ length: 26 }, (_, idx) => makeHistoryItem(idx, false));
  assert.equal(filterHistorySessions(list, '').length, 26);
  assert.equal(filterHistorySessions(list, 'session 21').length, 1);
  assert.equal(filterHistorySessions(list, 'agy').length, 9);
  assert.equal(filterHistorySessions(list, 'no-such-session').length, 0);
});

test('tab shortcuts suppress modals and reopen survives a reload round-trip', () => {
  assert.equal(workspaceTabShortcut({ key: 'w', ctrlKey: true, modalOpen: true }), null);
  assert.equal(workspaceTabShortcut({ key: 'Tab', ctrlKey: true }), 'cycle-next');
  assert.equal(workspaceTabShortcut({ key: ']', altKey: true }), 'cycle-next');
  assert.equal(workspaceTabShortcut({ key: 'T', ctrlKey: true, shiftKey: true }), 'reopen');

  const opened = reduceWorkspaceTabs(
    emptyWorkspaceTabsState(),
    { type: 'openAgent', hostId: 'host-a', sessionId: 'session-a', at: 1 },
  );
  const reopened = reduceWorkspaceTabs(
    reduceWorkspaceTabs(opened, { type: 'close', id: opened.activeId! }, {}),
    { type: 'reopen', at: 2 },
  );
  const raw = serializeWorkspaceTabs(reopened, 'user-1');
  const restored = parseWorkspaceTabs(raw, 'user-1');
  assert.equal(restored.tabs.length, 1);
  assert.equal(restored.activeId, restored.tabs[0].id);
  assert.equal(restored.closed.length, 0);
});

test('32-paseo-nav.css uses only theme.css semantic variables (zero raw color literals)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const css = fs.readFileSync(
    path.resolve(here, '../src/styles/components/32-paseo-nav.css'),
    'utf8',
  );
  const theme = fs.readFileSync(
    path.resolve(here, '../src/styles/theme.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals');
  assert.doesNotMatch(css, /\brgba?\s*\(/i, 'no rgb/rgba color literals');
  assert.doesNotMatch(css, /\bhsla?\s*\(/i, 'no hsl/hsla color literals');
  const definedVars = new Set([...theme.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map((m) => m[1]));
  const usedVars = new Set([...css.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)].map((m) => m[1]));
  const undefinedVars = [...usedVars].filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'every CSS variable in 32-paseo-nav.css must exist in theme.css');
});
