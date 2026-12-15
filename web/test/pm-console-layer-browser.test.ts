import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('PM console keeps event listeners while loading its modal lazily', {
  timeout: 60_000,
}, async t => {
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

  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19456, open: false },
    logLevel: 'error',
  });
  try {
    await server.listen();
  } catch (error) {
    await browser.close();
    await server.close();
    throw error;
  }

  const address = server.httpServer!.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/test/fixtures/pm-console-layer.html`;
  fs.mkdirSync('.artifacts/pm-console-layer', { recursive: true });
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    assert.equal(await page.locator('body').innerText(), '');

    await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('sovrel:pm-open-intake', {
        detail: {
          projectId: 'project',
          initialDraftText: 'Lazy modal retained its event payload.',
          phases: ['M5.4'],
        },
      }));
    });

    await page.getByTestId('issue-intake-modal').waitFor({ timeout: 15_000 });
    assert.match(
      await page.getByTestId('issue-intake-modal').innerText(),
      /Lazy modal retained its event payload/,
    );
    assert.deepEqual(errors, []);
    await page.screenshot({
      path: '.artifacts/pm-console-layer/intake-390.png',
      fullPage: true,
    });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({
      path: '.artifacts/pm-console-layer/intake-1440.png',
      fullPage: true,
    });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await context.close();
  } finally {
    await browser.close();
    await server.close();
  }
});
