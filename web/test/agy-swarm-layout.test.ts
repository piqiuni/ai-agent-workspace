import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import type { AgySwarmSnapshot, SessionStatus } from '../src/lib/api';
import { setLocale } from '../src/i18n/store';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
setLocale('en-US');

const { AgySwarmPanel } = await import('../src/components/swarm/AgySwarmPanel');

const longTitle =
  'Wave 17: full-stack verification of the multi-agent inspector, historical snapshots, and narrow layouts across desktop, tablet and mobile devices with multiple services';

const snapshot: AgySwarmSnapshot = {
  conversationId: 'layout-swarm',
  summary: {
    hasSwarm: true,
    title: longTitle,
    activeCount: 1,
    waitingCount: 2,
    stoppedCount: 0,
    killedCount: 1,
    totalMembers: 4,
    boardHeadSeq: 662,
    planDone: 3,
    planTotal: 6,
    updatedAt: 1_700_000_000_000,
  },
  members: [
    {
      name: 'coordinator',
      role: 'coordinator',
      model: 'claude-sonnet',
      state: 'waiting',
      workspaceMode: 'inherit',
      briefPreview: 'Coordinate wave 17 and dispatch verification work',
      lastSeq: 662,
      lastActiveAt: 1_700_000_000_000,
    },
    {
      name: 'frontend-worker',
      role: 'worker',
      model: 'gemini-2.5-pro',
      state: 'waiting',
      workspaceMode: 'branch',
      briefPreview: 'Reconcile the right-side inspector geometry across desktop and narrow layouts',
      lastSeq: 660,
      lastActiveAt: 1_700_000_000_000,
    },
    {
      name: 'verifier-worker',
      role: 'worker',
      model: 'gpt-5',
      state: 'working',
      workspaceMode: 'share',
      briefPreview: 'Run focused layout assertions and report the validated evidence',
      lastSeq: 661,
      lastActiveAt: 1_700_000_000_000,
    },
    {
      name: 'archive-worker',
      role: 'worker',
      model: null,
      state: 'killed',
      workspaceMode: 'unknown',
      briefPreview: null,
      lastSeq: 640,
      lastActiveAt: 1_699_999_000_000,
    },
  ],
  plan: {
    title: longTitle,
    steps: [
      { title: 'Map the existing Swarm status contract and badge consumers', status: 'done' },
      { title: 'Introduce one lifecycle projection for all Swarm surfaces', status: 'done' },
      { title: 'Suppress ended counts, banners, and tab badges', status: 'done' },
      { title: 'Rebuild inspector title, overview, plan, and member rows', status: 'in_progress' },
      { title: 'Add narrow and desktop geometry coverage', status: 'pending' },
      { title: 'Run typecheck, i18n audit, and focused tests', status: 'failed' },
    ],
    summaryMarkdown: 'Wave 17 is in progress.',
    updatedAt: 1_700_000_000_000,
  },
  board: {
    headSeq: 662,
    sinceSeq: 1,
    hasMore: false,
    messages: [
      {
        seq: 660, agent: 'frontend-worker', kind: 'message',
        text: '[stall] Build output unavailable from the project host',
        truncated: false, mentions: [], timestamp: 1_700_000_000_000,
      },
      {
        seq: 661,
        agent: 'verifier-worker',
        kind: 'message',
        text: '@coordinator geometry pass is ready #662',
        truncated: false,
        mentions: ['coordinator'],
        timestamp: 1_700_000_000_000,
      },
    ],
  },
  truncated: false,
  collectedAt: 1_700_000_000_000,
};

function renderPanel(sessionStatus: SessionStatus): string {
  return renderToStaticMarkup(
    createElement(AgySwarmPanel, {
      hostId: 'local',
      conversationId: snapshot.conversationId,
      initialSnapshot: snapshot,
      hostSessions: [],
      currentSessionId: `agy:${snapshot.conversationId}`,
      sessionStatus,
      onClose: () => {},
    }),
  );
}

function pageHtml(panelHtml: string): string {
  const css = loadCss(
    'theme.css',
    'components.css',
    'components/31-activity-shell.css',
    'components/15-agy-swarm.css',
  );
  return `<!doctype html><html><head><style>${css}</style></head>
    <body><div style="display:flex;width:100%;height:900px">
      <div class="orchestration-inspector">${panelHtml}</div>
    </div></body></html>`;
}

test('AgySwarmPanel keeps titles, plans, members and actions inside 390px and desktop inspector widths', { timeout: 120_000 }, async (t) => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : process.env.PLAYWRIGHT_CHANNEL || process.platform === 'win32'
          ? { channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' }
          : {}),
    });
  } catch (error) {
    t.skip(`Browser unavailable: ${String(error)}`);
    return;
  }

  try {
    fs.mkdirSync('.artifacts/agy-swarm-layout', { recursive: true });
    const page = await browser.newPage();
    const overlaps = (
      left: { x: number; y: number; width: number; height: number },
      right: { x: number; y: number; width: number; height: number },
    ) =>
      left.x < right.x + right.width &&
      right.x < left.x + left.width &&
      left.y < right.y + right.height &&
      right.y < left.y + left.height;

    for (const width of [390, 820, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(pageHtml(renderPanel('running')), { waitUntil: 'load' });
      await page.screenshot({
        path: `.artifacts/agy-swarm-layout/live-${width}.png`,
        fullPage: true,
      });

      const titleBox = await page.locator('.swarm-panel__title').boundingBox();
      const actionsBox = await page.locator('.swarm-panel__actions').boundingBox();
      const collapsedHeight = await page
        .locator('.swarm-panel__title span')
        .evaluate((element) => element.getBoundingClientRect().height);
      const lineHeight = await page
        .locator('.swarm-panel__title span')
        .evaluate((element) => parseFloat(getComputedStyle(element).lineHeight));
      const planHeights = await page
        .locator('.swarm-plan-step')
        .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
      const memberMainHeights = await page
        .locator('.swarm-worker-row__main')
        .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().height));
      const overflow = await page.evaluate(() => ({
        documentOverflowX: document.documentElement.scrollWidth - innerWidth,
        inspectorOverflowX:
          document.querySelector('.orchestration-inspector')!.scrollWidth -
          document.querySelector('.orchestration-inspector')!.clientWidth,
      }));
      const nestedScrolls = await page.evaluate(() => {
        const found: string[] = [];
        for (const element of document.querySelectorAll('.swarm-panel *')) {
          if (element.classList.contains('swarm-panel__body')) continue;
          const style = getComputedStyle(element);
          if (
            (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
            element.scrollHeight > element.clientHeight + 2
          ) {
            found.push(element.className);
          }
        }
        return found;
      });

      assert.ok(titleBox && actionsBox, `${width}px title and actions render`);
      assert.ok(overflow.documentOverflowX <= 0, `${width}px document has no horizontal overflow`);
      assert.ok(overflow.inspectorOverflowX <= 1, `${width}px inspector has no horizontal overflow`);
      assert.equal(overlaps(titleBox!, actionsBox!), false, `${width}px title and actions do not overlap`);
      assert.ok(
        collapsedHeight <= lineHeight * 2 + 2,
        `${width}px title stays clamped to two lines`,
      );
      assert.ok(planHeights.length > 0, `${width}px plan rows render`);
      assert.ok(
        Math.max(...planHeights) - Math.min(...planHeights) <= 1,
        `${width}px plan rows keep one fixed height`,
      );
      assert.ok(
        memberMainHeights.every((height) => height <= 32),
        `${width}px member rows stay compact`,
      );
      assert.deepEqual(nestedScrolls, [], `${width}px removes nested vertical scroll containers`);
      assert.equal(await page.locator('.swarm-lifecycle').count(), 1);
      assert.equal(await page.getByRole('progressbar').getAttribute('aria-valuenow'), '50');
      assert.equal(await page.locator('.swarm-plan-step--done').count(), 3);
      assert.equal(await page.locator('[data-swarm-state="blocked"]').count(), 1);
      assert.equal(await page.locator('.swarm-pill--blocked').innerText(), '1 blocked');
      assert.equal(await page.locator('[data-swarm-state="killed"]').count(), 1);
      assert.equal(await page.locator('.swarm-panel__body').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      const step = page.locator('.swarm-plan-step__title summary').first();
      await step.click();
      assert.equal(await step.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
      await step.click();

      await page.evaluate(() => {
        document.querySelector('.swarm-panel__title')!.classList.add('is-expanded');
      });
      const expandedHeight = await page
        .locator('.swarm-panel__title span')
        .evaluate((element) => element.getBoundingClientRect().height);
      const expandedTitleBox = await page.locator('.swarm-panel__title').boundingBox();
      const expandedActionsBox = await page.locator('.swarm-panel__actions').boundingBox();
      assert.ok(expandedHeight > lineHeight * 2, `${width}px expanded title reveals full text`);
      assert.equal(
        overlaps(expandedTitleBox!, expandedActionsBox!),
        false,
        `${width}px expanded title does not overlap actions`,
      );

      await page.setContent(pageHtml(renderPanel('idle')), { waitUntil: 'load' });
      await page.screenshot({
        path: `.artifacts/agy-swarm-layout/ended-${width}.png`,
        fullPage: true,
      });
      const endedOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      );
      const endedTitleBox = await page.locator('.swarm-panel__title').boundingBox();
      const endedActionsBox = await page.locator('.swarm-panel__actions').boundingBox();
      assert.ok(endedOverflow <= 0, `${width}px ended snapshot has no horizontal overflow`);
      assert.equal(
        overlaps(endedTitleBox!, endedActionsBox!),
        false,
        `${width}px ended title and actions do not overlap`,
      );
      assert.equal(await page.locator('.swarm-panel__live').count(), 0, `${width}px ended panel hides live sync`);
      assert.equal(await page.locator('.swarm-plan-step--in_progress, .swarm-plan-step--pending, [data-swarm-state="blocked"]').count(), 0);
      assert.equal(
        /1 working|1 waiting/.test(await page.locator('body').innerText()),
        false,
        `${width}px ended panel suppresses live counts`,
      );
      assert.match(
        await page.locator('body').innerText(),
        /Ended · historical snapshot/,
        `${width}px ended panel is labelled historical`,
      );
      setLocale('zh-CN');
      await page.setContent(pageHtml(renderPanel('error')), { waitUntil: 'load' });
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      assert.match(await page.locator('.swarm-lifecycle').innerText(), /异常结束/);
      assert.equal(await page.locator('.swarm-plan-step--incomplete').count(), 2);
      assert.equal(await page.locator('.swarm-plan-step--failed').count(), 1);
      await page.locator('.swarm-panel').screenshot({ path: `.artifacts/agy-swarm-layout/error-${width}.png` });
      setLocale('en-US');
    }
  } finally {
    await browser.close();
  }
});
