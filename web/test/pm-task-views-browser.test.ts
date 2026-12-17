import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'vite';
import { chromium, type Page } from 'playwright-core';
import { TASK_STATUSES } from '../src/views/plan/tasks/model';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';

const items = Array.from({ length: 5000 }, (_, index) => ({
  id: `MD-${index}`, ref: `MD-${index}`, title: `Task ${index}`, type: 'task', phase: null,
  status: TASK_STATUSES[index % 8], priority: 'p1', ownerFiles: [], dependsOn: [], parentRef: null,
  githubIssue: null, dod: [], body: '', updatedAt: 123, contentDigest: `digest-${index}`,
  labels: ['research'], keyResultRefs: ['kr-one'], dueDate: '2026-01-01',
}));
test('unified task views virtualize 10k rows, preserve filters, isolate access and fence unknown batches', { timeout: 180_000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }),
  });
  const listener = await listenOnEphemeralPort(createHttpServer);
  const http = listener.server as ReturnType<typeof createHttpServer>;
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { middlewareMode: true, hmr: { server: http } }, logLevel: 'error' });
  http.on('request', server.middlewares);
  let writes = 0;
  let outcome: 'conflict' | 'unknown' | 'saved' = 'conflict';
  let holdConfig = false;
  let releaseConfig: (() => void) | null = null;
  const route = async (page: Page) => page.route('**/api/projects/**', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname.includes('/items/')) {
      writes++;
      assert.equal(request.postDataJSON().expectedDigest, 'digest-0');
      if (outcome === 'unknown') { await route.abort('failed'); return; }
      await route.fulfill({ status: outcome === 'conflict' ? 409 : 200, json: outcome === 'conflict'
        ? { error: 'changed' } : { item: items[0] } });
    } else if (url.pathname.endsWith('/config')) {
      if (holdConfig) {
        holdConfig = false;
        await new Promise<void>(resolve => { releaseConfig = resolve; });
      }
      await route.fulfill({ json: { config: { mode: url.pathname.includes('/b/') ? 'github' : 'markdown', githubRepo: 'fixture/repo' } } });
    } else if (url.pathname.endsWith('/board')) await route.fulfill({ json: { items, conflicts: [] } });
    else await route.fulfill({ status: 404, json: { error: 'missing' } });
  });
  try {
    const url = `${listener.url}/test/fixtures/plan-tasks.html`;
    fs.mkdirSync('.artifacts/pm-tasks', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(locale => localStorage.setItem('codex.prefs.locale', locale), locale);
      await route(page); await page.goto(url);
      await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '10000');
      assert.ok(await page.locator('[data-task-row]').count() <= 24);
      await page.locator('[data-task-window]').focus(); await page.keyboard.press('End'); await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelector('[data-testid="selected-task"]')?.textContent === 'b/MD-4999');
      assert.ok(await page.locator('[data-task-row]').count() <= 24);
      const mode = (en: string, zh: string) => page.getByRole('button', { name: locale === 'en-US' ? en : zh, exact: true });
      await mode('List', '列表').click(); assert.equal(await page.getByTestId('task-total').innerText(), '10000');
      const grid = page.locator('[data-task-window]').first();
      const checkCompactGrid = async () => {
        await page.waitForFunction(() => document.querySelector('[data-task-window]')?.getAttribute('data-compact') === 'true');
        assert.equal(await grid.evaluate(node => node.scrollWidth <= node.clientWidth), true);
        await grid.focus();
        await page.keyboard.press('End');
        await page.waitForFunction(() => {
          const window = document.querySelector('[data-task-window]')!;
          const active = window.querySelector('.pm-tasks__row--active');
          return active && active.getAttribute('aria-rowindex') === window.getAttribute('aria-rowcount')
            && active.getBoundingClientRect().bottom <= window.getBoundingClientRect().bottom + 1;
        });
        await page.keyboard.press('Home');
        await page.waitForFunction(() => document.querySelector('.pm-tasks__row--active')?.getAttribute('aria-rowindex') === '1');
        const first = grid.locator('[data-task-row]').first();
        assert.equal(await first.evaluate(row => {
          const ref = row.querySelector('[data-column="ref"]')!.getBoundingClientRect();
          const title = row.querySelector('[data-column="title"]')!.getBoundingClientRect();
          return title.bottom <= ref.top + 1 && title.width >= row.clientWidth * 0.7;
        }), true);
      };
      if (width > 620) {
        await grid.evaluate(node => { node.style.width = '360px'; });
      }
      await checkCompactGrid();
      await grid.screenshot({ path: `.artifacts/pm-tasks/list-${locale}-${width}.png` });
      if (width > 620) {
        await grid.evaluate(node => { node.style.width = ''; });
        await page.waitForFunction(() => document.querySelector('[data-task-window]')?.getAttribute('data-compact') === 'false');
      }
      await mode('Board', '看板').click(); assert.equal(await page.getByTestId('task-total').innerText(), '10000');
      assert.equal(await page.locator('.pm-tasks__board section').count(), 8);
      assert.ok(await page.locator('[data-task-row]').count() <= 8 * 24);
      await checkCompactGrid();
      await page.locator('.pm-tasks__board').screenshot({ path: `.artifacts/pm-tasks/board-${locale}-${width}.png` });
      await page.locator('.pm-tasks__filters details').first().locator('summary').click();
      await page.locator('.pm-tasks__filter-fields select').nth(1).selectOption('cancelled');
      assert.equal(await page.getByTestId('task-total').innerText(), '1250');
      await mode('Table', '表格').click(); assert.equal(await page.getByTestId('task-total').innerText(), '1250');
      await mode('Save view', '保存视图').click();
      await page.reload();
      await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '1250');
      await page.getByTestId('revoke-project').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '625');
      assert.equal((await page.locator('.pm-tasks').innerText()).includes('Beta'), false);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: `.artifacts/pm-tasks/${locale}-${width}.png`, fullPage: true });
      await page.getByTestId('switch-user').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '5000');
      await context.close();
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'en-US'));
    await route(page); await page.goto(url);
    await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '10000');
    await page.getByLabel('Select Alpha/MD-0', { exact: true }).check();
    await page.getByLabel('Batch priority', { exact: true }).selectOption('p0');
    await page.getByRole('button', { name: 'Preview batch', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm batch', exact: true }).click();
    await page.getByText('Conflict: refresh and preview current source', { exact: false }).waitFor();
    assert.equal(writes, 1);
    outcome = 'unknown';
    await page.getByRole('button', { name: 'Preview batch', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm batch', exact: true }).click();
    await page.getByText('Outcome unknown; inspect the source before another write', { exact: false }).waitFor();
    assert.equal(writes, 2);
    await page.reload();
    await page.getByLabel('Select Alpha/MD-0', { exact: true }).check();
    await page.getByLabel('Batch priority', { exact: true }).selectOption('p0');
    await page.getByRole('button', { name: 'Preview batch', exact: true }).click();
    await page.getByText('Previous write outcome unknown; inspect the source', { exact: false }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Confirm batch', exact: true }).isDisabled(), true);
    assert.equal(writes, 2);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.locator('.pm-tasks__filters details').first().locator('summary').click();
    await page.locator('.pm-tasks__filter-fields select').first().selectOption('b');
    await page.getByLabel('Select Beta/MD-0', { exact: true }).check();
    await page.getByRole('button', { name: 'Preview batch', exact: true }).click();
    await page.getByText('Read only: conditional updates unavailable', { exact: false }).waitFor();
    await page.getByTestId('revoke-project').click();
    assert.equal(await page.getByRole('button', { name: 'Confirm batch', exact: true }).count(), 0);
    assert.equal(writes, 2);
    await context.close();
    const raceContext = await browser.newContext();
    const racePage = await raceContext.newPage();
    await racePage.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'en-US'));
    await route(racePage); await racePage.goto(url);
    await racePage.getByLabel('Select Alpha/MD-0', { exact: true }).check();
    await racePage.getByLabel('Batch priority', { exact: true }).selectOption('p0');
    await racePage.getByRole('button', { name: 'Preview batch', exact: true }).click();
    holdConfig = true;
    await racePage.getByRole('button', { name: 'Confirm batch', exact: true }).click();
    await racePage.waitForFunction(() => document.querySelector('.pm-tasks__preview button')?.hasAttribute('disabled'));
    assert.ok(releaseConfig);
    await racePage.getByTestId('switch-user').click();
    releaseConfig!();
    await racePage.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '10000');
    assert.equal(writes, 2);
    await raceContext.close();
  } finally { await browser.close(); await server.close(); await new Promise<void>(resolve => http.close(() => resolve())); }
});
