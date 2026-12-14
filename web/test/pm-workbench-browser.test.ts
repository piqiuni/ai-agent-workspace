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
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    await page.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'en-US'));
    let reads = 0;
    await page.route('**/api/projects/project/pm/artifacts', route => {
      reads++;
      return route.fulfill({ status: reads === 1 ? 503 : 200, contentType: 'application/json',
        body: reads === 1 ? JSON.stringify({ error: 'unavailable' }) : JSON.stringify({ versions: [] }) });
    });
    await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/pm-workbench.html?full`);
    await page.locator('.plan-workbench__artifacts [role="alert"]').waitFor();
    await page.locator('.plan-workbench__artifacts').getByRole('button', { name: 'Refresh' }).click();
    await page.waitForFunction(() => !document.querySelector('.plan-workbench__artifacts [role="alert"]'));
    assert.equal(reads, 2);
    await page.screenshot({ path: '.artifacts/workbench/full-en-US-390.png' });
    await page.getByRole('button', { name: 'Approvals', exact: true }).focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.getByTestId('opened').textContent(), 'approvals');
    await page.getByRole('button', { name: 'Sessions', exact: true }).click();
    assert.equal(await page.getByTestId('opened').textContent(), 'sessions');
    await page.getByRole('button', { name: 'Plan drafts', exact: true }).click();
    await page.locator('.plan-workbench__drafts').getByRole('button', { name: 'Intake in Chat' }).waitFor();
    await page.context().setOffline(true);
    await page.getByText('Offline. Connection-dependent data may be unavailable.').waitFor();
    await page.context().setOffline(false);
    await page.getByRole('button', { name: 'New Work Item', exact: true }).click();
    await page.getByRole('button', { name: 'Create Item', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.close();
    for (const locale of ['zh-CN', 'en-US']) {
      const full = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await full.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      await full.route('**/api/projects/project/pm/artifacts', route => route.fulfill({
        contentType: 'application/json', body: JSON.stringify({ versions: [] }),
      }));
      await full.goto(`http://127.0.0.1:${address.port}/test/fixtures/pm-workbench.html?full`);
      for (const width of [390, 900, 1440]) {
        await full.setViewportSize({ width, height: 844 });
        for (const theme of ['light', 'dark']) {
          await full.evaluate(value => document.documentElement.dataset.theme = value, theme);
          assert.equal(await full.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
          await full.screenshot({ path: `.artifacts/workbench/full-${locale}-${width}-${theme}.png` });
        }
      }
      await full.close();
    }
  } finally { await browser.close(); await server.close(); }
});
