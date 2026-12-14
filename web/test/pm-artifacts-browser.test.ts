import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('artifacts localize filters and compare versions without executing preview markup', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }),
  });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19466, open: false }, logLevel: 'error' });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/pm-artifacts', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      await page.route('**/api/projects/project/pm/artifacts/versions/*/preview', route =>
        route.fulfill({ json: { availability: 'available', mode: 'text', bytes: 72,
          text: `<script>window.artifactExecuted=true</script>\n${route.request().url().includes('version-1') ? 'Previous' : 'Current'} evidence` } }));
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/plan-artifacts.html`);
      await page.getByTestId('plan-artifacts-tab').waitFor().catch(cause => {
        throw new Error(`Artifact fixture did not render: ${errors.join('; ')}`, { cause });
      });
      await page.getByRole('button', { name: /Release evidence/ }).first().click();
      await page.locator('.plan-artifacts__text').waitFor();
      await page.getByLabel(locale === 'zh-CN' ? '对比版本' : 'Compare version').selectOption('version-1');
      await page.locator('.plan-artifacts__text').nth(1).waitFor();
      assert.equal(await page.evaluate(() => (window as Window & { artifactExecuted?: boolean }).artifactExecuted), undefined);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.locator('body').innerText().then(text => text.includes('⟦')), false);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: `.artifacts/pm-artifacts/${locale}-${width}.png`, fullPage: true });
      const form = page.locator('.plan-artifacts__register');
      for (const input of await form.locator('input').all()) await input.fill('prior-project');
      await form.locator('select').first().selectOption('artifact_fixture');
      await form.locator('select').last().selectOption('external');
      await page.locator('.plan-artifacts__detail textarea').fill('prior review');
      await page.locator('.plan-artifacts__detail input').fill('prior criterion');
      await form.getByRole('button').scrollIntoViewIfNeeded();
      assert.equal(await form.getByRole('button').isVisible(), true);
      await page.getByRole('button', { name: 'Switch project' }).click();
      assert.equal(await page.locator('.plan-artifacts__detail textarea').count(), 0);
      for (const input of await form.locator('input').all()) assert.equal(await input.inputValue(), '');
      assert.equal(await form.locator('select').first().inputValue(), '');
      assert.equal(await form.locator('select').last().inputValue(), 'file');
      await context.close();
    }
  } finally { await browser.close(); await server.close(); }
});
