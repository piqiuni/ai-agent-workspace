import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';

test('project layout restores references, renders actual paired content and drops revoked content', { timeout: 180_000 }, async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }) });
  const listener = await listenOnEphemeralPort(createHttpServer);
  const http = listener.server as ReturnType<typeof createHttpServer>;
  const vite = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { middlewareMode: true, hmr: { server: http } }, logLevel: 'error' });
  http.on('request', vite.middlewares);
  let writes = 0;
  try {
    fs.mkdirSync('.artifacts/pm-layout', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1440]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage(), errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(locale => localStorage.setItem('codex.prefs.locale', locale), locale);
      await page.route('**/api/**', async route => {
        if (!new URL(route.request().url()).pathname.startsWith('/api/')) { await route.continue(); return; }
        if (route.request().method() !== 'GET') writes++;
        const url = route.request().url();
        if (url.endsWith('/config')) await route.fulfill({ json: { config: { mode: 'markdown' } } });
        else if (url.includes('/items/')) await route.fulfill({ json: { item: { id: 'MD-1', ref: 'MD-1', title: 'Requirements',
          body: 'Task body', status: 'ready', priority: 'p1', dod: [], ownerFiles: [], dependsOn: [],
          startDate: null, dueDate: null }, bindings: [] } });
        else if (url.endsWith('/bindings')) await route.fulfill({ json: { bindings: [] } });
        else if (url.includes('/runs')) await route.fulfill({ json: { runs: [] } });
        else if (url.includes('/sessions/')) await route.fulfill({ json: { turns: [{ id: 't', items: [{ id: 'i', text: 'Agent transcript' }] }] } });
        else if (url.includes('/git/')) await route.fulfill({ json: { files: [{ path: 'req.md', status: 'M', diff: '+Diff preview', additions: 1, deletions: 0 }] } });
        else await route.fulfill({ json: { doc: { content: '# Markdown requirements' } } });
      });
      await page.goto(`${listener.url}/test/fixtures/project-layouts.html`);
      try { await page.getByTestId('project-layout').waitFor({ timeout: 10_000 }); }
      catch (error) { throw new Error(`Layout failed: ${errors.join('; ')} ${await page.locator('body').innerText()}`, { cause: error }); }
      const selects = page.locator('.pm-layout__pane select');
      await selects.nth(0).selectOption({ index: 1 });
      await page.locator('.pm-layout__content button').first().click();
      await page.getByTestId('edit-title').fill('Retained layout draft');
      await page.keyboard.press('Escape');
      await page.getByRole('alertdialog').waitFor();
      await page.getByRole('alertdialog').getByRole('button').first().click();
      assert.equal(await page.getByTestId('edit-title').inputValue(), 'Retained layout draft');
      await page.reload();
      await page.locator('.pm-layout__content button').first().click();
      await page.waitForFunction(() => (document.querySelector('[data-testid="edit-title"]') as HTMLInputElement)?.value === 'Retained layout draft');
      await page.keyboard.press('Escape');
      await page.getByRole('alertdialog').getByRole('button').last().click();
      await page.locator('.pm-layout__focus button').nth(1).click();
      await selects.nth(1).selectOption({ index: 3 });
      await page.getByText('Agent transcript', { exact: true }).waitFor();
      if (width > 1000) {
        await page.getByRole('separator').press('ArrowRight');
        assert.equal(await page.getByRole('separator').getAttribute('aria-valuenow'), '55');
        assert.equal(await page.getByText('Task body', { exact: true }).isVisible(), true);
      }
      await page.screenshot({ path: `.artifacts/pm-layout/task-session-${locale}-${width}.png`, fullPage: true });
      await page.reload();
      await page.getByText('Agent transcript', { exact: true }).waitFor();
      if (width > 1000) {
        assert.equal(await page.getByRole('separator').getAttribute('aria-valuenow'), '55');
        await page.setViewportSize({ width: 390, height: 900 });
        await page.waitForFunction(() => document.querySelector('.pm-layout__panes')?.getAttribute('data-split') === 'false');
        assert.equal(await page.locator('.pm-layout__pane:visible').count(), 1);
        await page.setViewportSize({ width, height: 900 });
        await page.getByRole('separator').waitFor();
        assert.equal(await page.getByRole('separator').getAttribute('aria-valuenow'), '55');
      }
      await page.locator('.pm-layout__focus button').nth(0).click();
      await selects.nth(0).selectOption({ index: 2 });
      await page.getByText('Markdown requirements', { exact: true }).waitFor();
      await page.locator('.pm-layout__focus button').nth(1).click();
      await selects.nth(1).selectOption({ index: 4 });
      await page.getByText('+Diff preview', { exact: true }).waitFor();
      await page.screenshot({ path: `.artifacts/pm-layout/doc-diff-${locale}-${width}.png`, fullPage: true });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.getByTestId('revoke').click();
      assert.equal(await page.locator('.pm-layout').innerText().then(text =>
        text.includes('Agent transcript') || text.includes('Markdown requirements') || text.includes('Diff preview')), false);
      const close = page.locator('.pm-layout__pane:visible header button').first();
      await close.click();
      assert.equal(await page.locator('.pm-layout__pane:visible select').first().inputValue(), '');
      await page.getByTestId('user').click();
      assert.equal(await selects.nth(0).inputValue(), '');
      assert.deepEqual(errors, []);
      await context.close();
    }
    assert.equal(writes, 0);
  } finally { await browser.close(); await new Promise<void>(resolve => http.close(() => resolve())); await vite.close(); }
});
