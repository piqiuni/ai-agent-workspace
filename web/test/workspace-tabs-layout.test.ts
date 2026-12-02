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

import {
  emptyWorkspaceTabsState,
  parseWorkspaceTabs,
  reduceWorkspaceTabs,
  serializeWorkspaceTabs,
  workspaceTabShortcut,
} from '../src/lib/workspaceTabs';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');
const { WorkspaceTabBar } = await import('../src/components/WorkspaceTabBar');

const here = path.dirname(fileURLToPath(import.meta.url));
const styles = ['theme.css', 'components.css']
  .map((name) => fs.readFileSync(path.join(here, '../src/styles', name), 'utf8'))
  .join('\n');

const items = Array.from({ length: 6 }, (_, index) => ({
  id: `agent:host:${index}`,
  kind: index === 1 ? 'terminal' : index === 2 ? 'service' : 'agent',
  title:
    index === 0
      ? 'A deliberately long active session title that must ellipsize'
      : `Workspace tab ${index + 1}`,
  running: index === 3,
  approval: index === 4,
  dormant: index === 5,
}));

function renderTabs(compact = false) {
  return renderToStaticMarkup(
    createElement(
      'div',
      { className: 'workbench' },
      createElement(WorkspaceHeader, {
        title: 'Project alpha',
        railCollapsed: false,
        onToggleRail: () => {},
        approvalCount: 2,
        onOpenInbox: () => {},
        inspector: 'changes',
        onInspector: () => {},
        onOpenSettings: () => {},
      }),
      createElement(WorkspaceTabBar, {
        items,
        activeId: items[0].id,
        compact,
        onSelect: () => {},
        onClose: () => {},
        onNewSession: () => {},
        onOpenTerminal: () => {},
      }),
    ),
  );
}

test('workspace header and tab strip keep their heights and single-line titles', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for the workspace tab layout fixture');
    return;
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(`<style>${styles}</style>${renderTabs()}`);

    assert.equal(
      await page.locator('.workspace-header').evaluate((el) => el.getBoundingClientRect().height),
      40,
    );
    assert.equal(
      await page.locator('.workspace-tabs').evaluate((el) => el.getBoundingClientRect().height),
      36,
    );
    assert.equal(await page.locator('.workspace-tab').count(), items.length);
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
      await page.locator('.workspace-tab__title').first().evaluate((el) => {
        const style = getComputedStyle(el);
        return {
          lines: el.getClientRects().length,
          overflow: style.overflow,
          whiteSpace: style.whiteSpace,
        };
      }).then((value) => value.lines === 1 && value.overflow === 'hidden' && value.whiteSpace === 'nowrap'),
      true,
      'tab titles stay on one ellipsized line',
    );
    assert.equal(
      await page.locator('.workspace-tab.is-active .workspace-tab__close').evaluate(
        (el) => getComputedStyle(el).opacity,
      ),
      '1',
      'the active tab exposes its close control',
    );
    assert.equal(
      await page.locator('.workspace-tab:not(.is-active) .workspace-tab__close').first().evaluate(
        (el) => getComputedStyle(el).opacity,
      ),
      '0',
      'inactive close controls stay out of the way until hover',
    );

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
  } finally {
    await browser.close();
  }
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
    reduceWorkspaceTabs(opened, { type: 'close', id: opened.activeId }, {}),
    { type: 'reopen', at: 2 },
  );
  const raw = serializeWorkspaceTabs(reopened, 'user-1');
  const restored = parseWorkspaceTabs(raw, 'user-1');
  assert.equal(restored.tabs.length, 1);
  assert.equal(restored.activeId, restored.tabs[0].id);
  assert.equal(restored.closed.length, 0);
});
