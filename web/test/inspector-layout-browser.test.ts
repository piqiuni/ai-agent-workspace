import assert from 'node:assert/strict';
import path from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

test('inspectors keep controls reachable in a narrow dock and mobile drawer', { timeout: 120_000 }, async () => {
  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'), logLevel: 'error',
    cacheDir: path.resolve('.artifacts/inspector-layout/vite'),
    optimizeDeps: { entries: ['test/fixtures/inspector-layout.html'] },
    server: { middlewareMode: true, hmr: false },
  });
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
    : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }) });
  const http = createHttpServer(server.middlewares);
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    assert.ok(address && typeof address === 'object');
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    for (const [width, height, locale, theme] of [
      [1440, 520, 'en-US', 'dark'], [820, 680, 'zh-CN', 'light'], [390, 760, 'en-US', 'light'],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const panel of ['git', 'terminal', 'services', 'files']) {
        await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/inspector-layout.html?panel=${panel}&locale=${locale}&theme=${theme}`);
        const dock = page.locator('.artifact-panel');
        await dock.waitFor();
        if (panel === 'files') await page.getByText('800 × 1400').waitFor();
        await dock.screenshot({ path: `.artifacts/inspector-layout/${panel}-${width}.png` });
        const overflow = await dock.evaluate(el => [el, ...el.querySelectorAll('.artifact-head, .artifact-scroll, .git-panel__tabs, .git-panel__commit, .service-panel__row, .media-tabs-toolbar, .media-tabs-footer')]
          .filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.className));
        assert.deepEqual(overflow, [], `${panel} at ${width}: ${overflow.join(', ')}`);
        if (panel === 'files') {
          const zoom = page.locator('.media-tabs-zoom');
          const initialScale = parseInt(await zoom.innerText(), 10);
          await page.locator('.media-tabs-icon-btn').first().click();
          assert.ok(parseInt(await zoom.innerText(), 10) < initialScale);
          const tab = page.getByRole('tab', { selected: true });
          await tab.press('End');
          assert.equal(await tab.getAttribute('aria-label'), 'three.png');
          await tab.press('Delete');
          assert.equal(await tab.getAttribute('aria-label'), 'two.png');
          assert.equal(await tab.evaluate(el => el === document.activeElement), true);
          assert.ok(await page.locator('img').evaluate(el => el.height <= el.parentElement!.clientHeight));
        } else if (panel === 'git') {
          await page.locator('textarea').fill('draft');
          const toggle = page.locator('.git-panel__commit-title');
          await toggle.click();
          assert.equal(await page.locator('textarea').isVisible(), false);
          await toggle.click();
          assert.equal(await page.locator('textarea').inputValue(), 'draft');
        } else if (panel === 'services') {
          assert.equal(await page.locator('[aria-current] .service-panel__port').innerText(), ':60123');
        }
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    http.close();
    await server.close();
  }
});
