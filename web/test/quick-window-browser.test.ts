import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('#358 recorder captures keys, rolls back conflicts and exposes stalled secondary startup', { timeout: 90_000 }, async (t) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.platform === 'win32' ? 'msedge' : undefined });
  } catch {
    t.skip('Chromium unavailable');
    return;
  }
  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 23279, open: false, strictPort: false },
    optimizeDeps: { entries: ['index.html', 'test/fixtures/quick-window.html'] },
    logLevel: 'error',
  });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}`;
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(12_000);
    const writes: string[] = [];
    await page.route(`${url}/api/**`, async (route) => {
      if (route.request().method() !== 'PUT') return route.fulfill({ json: {} });
      const settings = route.request().postDataJSON();
      writes.push(settings.shortcut);
      return route.fulfill({ json: { settings } });
    });
    await page.goto(`${url}/test/fixtures/quick-window.html`, { waitUntil: 'domcontentloaded' });
    const input = page.locator('[data-qw-hotkey-input]');
    for (const combo of ['Ctrl+Shift+K', 'Ctrl+Shift+Space', 'Alt+Space', 'Ctrl+Alt+Space']) {
      await page.getByRole('button', { name: combo, exact: true }).click();
      assert.equal(await input.inputValue(), combo);
    }
    await page.locator('.qw-hotkey-row button').click();
    assert.ok(await input.evaluate((el) => document.activeElement === el));
    await page.keyboard.press('Control+Shift+Y');
    assert.equal(await input.inputValue(), 'Ctrl+Shift+Y');
    await page.locator('[data-qw-hotkey-apply]').click();
    await page.locator('[data-qw-hotkey-status="conflict"]').waitFor();
    await page.locator('.qw-settings-controls:not([disabled])').waitFor();
    assert.deepEqual(writes, ['Ctrl+Shift+Y', 'Ctrl+Shift+Space']);
    assert.equal(await input.inputValue(), 'Ctrl+Shift+Y');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    // ?quick=1 mounts QuickComposeView immediately with an editable textarea and shows bootstrap error after timeout
    const quickPage = await browser.newPage();
    quickPage.setDefaultTimeout(12_000);
    await quickPage.clock.install();
    await quickPage.route(`${url}/api/**`, () => {});
    await quickPage.goto(`${url}/?quick=1`, { waitUntil: 'domcontentloaded' });
    const quickTextarea = quickPage.locator('[data-qw-composer="true"] textarea');
    await quickTextarea.waitFor();
    assert.equal(await quickTextarea.isDisabled(), false);
    await quickPage.clock.fastForward(9_000);
    await quickPage.locator('[data-qw-bootstrap-error="true"]').waitFor();
    await quickPage.close();
    // popout secondary route still exposes stalled startup recovery after timeout
    const child = await browser.newPage();
    child.setDefaultTimeout(12_000);
    await child.clock.install();
    await child.route(`${url}/api/**`, () => {});
    await child.goto(`${url}/?mode=popout&host=test&session=abc`, { waitUntil: 'domcontentloaded' });
    await child.locator('.boot-view').waitFor();
    await child.clock.fastForward(16_000);
    await child.locator('[data-testid="secondary-window-recovery"]').waitFor();
    assert.equal(await child.getByRole('button').count(), 2);
    await child.close();
  } finally {
    await browser.close();
    await server.close();
  }
});
