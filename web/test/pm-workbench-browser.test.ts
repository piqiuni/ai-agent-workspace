import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('workbench restores return scroll across layouts, locales and themes', { timeout: 120_000 }, async () => {
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19463, open: false }, logLevel: 'error' });
  const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ||
    (process.platform === 'win32' ? 'msedge' : 'chrome'), headless: true });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/workbench', { recursive: true });
    for (const locale of ['zh-CN', 'en-US']) {
      for (const width of [390, 900, 1440]) {
        const page = await browser.newPage({ viewport: { width, height: 844 } });
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
        await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/pm-workbench.html`);
        await page.getByTestId('plan-workbench').waitFor();
        for (const theme of ['light', 'dark']) {
          await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
          await page.screenshot({ path: `.artifacts/workbench/${locale}-${width}-${theme}.png` });
        }
        const canvas = page.locator('.plan-canvas');
        await canvas.evaluate(element => { element.scrollTop = 160; });
        await page.waitForFunction(() => (JSON.parse(sessionStorage.getItem('pm:workbench-return:fixture') ?? '{}')).scrollTop > 0);
        await page.locator('.plan-overview-row').nth(5).evaluate(element => (element as HTMLButtonElement).click());
        await page.getByRole('button', { name: 'Back', exact: true }).click();
        assert.ok(await canvas.evaluate(element => element.scrollTop) > 0);
        assert.deepEqual(errors, []);
        await page.close();
      }
    }
  } finally { await browser.close(); await server.close(); }
});
