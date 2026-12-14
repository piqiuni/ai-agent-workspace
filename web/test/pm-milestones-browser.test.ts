import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('milestone delivery renders localized states and fits narrow and desktop viewports', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : process.env.PLAYWRIGHT_CHANNEL || process.platform === 'win32'
        ? { channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' } : {}),
  });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19459, open: false }, logLevel: 'error' });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/pm-milestones', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) {
      for (const width of [390, 1280]) {
        const context = await browser.newContext({ viewport: { width, height: 900 } });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
        await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/plan-milestones.html`);
        await page.getByTestId('plan-milestones').waitFor();
        await page.getByText(locale === 'zh-CN' ? '已阻塞' : 'Blocked', { exact: true }).first().waitFor();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
        const acceptance = page.locator('input[type="checkbox"]');
        assert.equal(await acceptance.count(), 1);
        assert.equal(await acceptance.isDisabled(), true);
        assert.equal(await acceptance.isChecked(), false);
        assert.equal(await page.locator('body').innerText().then(text => text.includes('⟦')), false);
        await page.screenshot({ path: `.artifacts/pm-milestones/${locale}-${width}.png`, fullPage: true });
        await context.close();
      }
    }
  } finally { await browser.close(); await server.close(); }
});
