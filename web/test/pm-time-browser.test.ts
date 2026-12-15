import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';

test('time views share filters, bounded rows, detail links and immediate access revocation', { timeout: 180_000 }, async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }) });
  const listener = await listenOnEphemeralPort(createHttpServer);
  const http = listener.server as ReturnType<typeof createHttpServer>;
  const vite = await createServer({ configFile: path.resolve('web/vite.config.ts'), server: { middlewareMode: true, hmr: { server: http } }, logLevel: 'error' });
  http.on('request', vite.middlewares);
  const items = Array.from({ length: 1000 }, (_, index) => ({
    id: `MD-${index}`, ref: `MD-${index}`, title: `Task ${index}`, type: 'task', phase: null,
    status: 'ready', priority: 'p1', ownerFiles: [], dependsOn: index ? [`MD-${index - 1}`] : ['unknown'],
    parentRef: null, githubIssue: null, dod: [], body: '', updatedAt: 1,
    startDate: index % 2 ? null : '2026-03-08', dueDate: index % 2 ? null : '2026-03-10',
  }));
  let writes = 0;
  try {
    const address = http.address(); assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/pm-time', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage(), errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(locale => localStorage.setItem('codex.prefs.locale', locale), locale);
      await page.route('**/api/projects/**', async route => {
        if (route.request().method() !== 'GET') writes++;
        if (route.request().url().endsWith('/config')) await route.fulfill({ json: { config: { mode: 'markdown' } } });
        else await route.fulfill({ json: { items, conflicts: [] } });
      });
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/plan-tasks.html`);
      await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '2000');
      for (const [mode, en, zh] of [['timeline', 'Timeline', '时间线'], ['calendar', 'Calendar', '日历'], ['dependencies', 'Dependencies', '依赖']]) {
        await page.getByRole('button', { name: locale === 'en-US' ? en : zh, exact: true }).click();
        if (mode !== 'dependencies') await page.getByLabel(locale === 'en-US' ? 'Date' : '日期', { exact: true }).fill('2026-03-08');
        const surface = page.getByTestId(`task-${mode}`);
        assert.ok(await surface.locator('[data-time-task]').count() <= 24);
        await surface.locator('[data-time-task] button').first().click();
        assert.match(await page.getByTestId('selected-task').innerText(), /^[ab]\/MD-/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: `.artifacts/pm-time/${mode}-${locale}-${width}.png`, fullPage: true });
      }
      await page.getByTestId('revoke-project').click();
      await page.waitForFunction(() => document.querySelector('[data-testid="task-total"]')?.textContent === '1000');
      assert.equal((await page.locator('.pm-tasks').innerText()).includes('Beta'), false);
      await page.getByRole('button', { name: locale === 'en-US' ? 'Calendar' : '日历', exact: true }).click();
      await page.getByLabel(locale === 'en-US' ? 'Date' : '日期', { exact: true }).fill('2026-03-08');
      const zone = page.getByLabel(`Alpha ${locale === 'en-US' ? 'View time zone' : '视图时区'}`, { exact: true });
      await zone.fill('America/New_York'); await zone.press('Tab');
      await page.getByRole('button', { name: locale === 'en-US' ? 'Save view' : '保存视图', exact: true }).click();
      await page.reload();
      await page.getByTestId('task-calendar').waitFor();
      assert.equal(await page.getByLabel(`Alpha ${locale === 'en-US' ? 'View time zone' : '视图时区'}`, { exact: true }).inputValue(), 'America/New_York');
      await page.getByTestId('switch-user').click();
      await page.locator('[data-task-window]').waitFor();
      assert.equal(await page.getByLabel(`Alpha ${locale === 'en-US' ? 'View time zone' : '视图时区'}`, { exact: true }).inputValue(), 'UTC');
      assert.deepEqual(errors, []);
      await context.close();
    }
    assert.equal(writes, 0);
  } finally { await browser.close(); await new Promise<void>(resolve => http.close(() => resolve())); await vite.close(); }
});
