import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';

test('automation creation, pause and confirmed review remain bounded and bilingual', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }), headless: true,
  });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { middlewareMode: true, hmr: false, open: false }, logLevel: 'error' });
  const listener = await listenOnEphemeralPort(() => http.createServer(server.middlewares));
  const artifacts = path.resolve('.artifacts/pm-automation');
  fs.mkdirSync(artifacts, { recursive: true });
  try {
    for (const locale of ['en-US', 'zh-CN']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let rules: Record<string, unknown>[] = [], saves = 0;
      let creationId: string | null = null, creationAttempts = 0;
      await page.route('**/api/**', async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        const json = (body: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
        if (pathname.endsWith('/rules')) {
          const input = route.request().postDataJSON();
          if (!input.id) {
            assert.match(input.operationId, /^[a-f0-9-]{36}$/);
            creationAttempts++;
            if (creationId) assert.equal(input.operationId, creationId);
            creationId = input.operationId;
          }
          rules = [{ ...input, id: 'rule', revision: 1, nextAt: 1800000000000 }];
          if (!input.id && creationAttempts === 1) return route.abort('failed');
          return json({ rule: rules[0] });
        }
        if (pathname.endsWith('/preview')) return json({ content: '# Review\nEvidence', previewId: 'one', previewDigest: 'digest' });
        if (pathname.endsWith('/save')) {
          saves++;
          assert.equal(route.request().postDataJSON().confirm, true);
          return route.abort('failed');
        }
        return json({ rules, runs: [{ id: 'run', ruleId: 'rule', status: 'ready', reason: null,
          period: { startDate: '2026-12-01', endDate: '2026-12-08' } }] });
      });
      await page.goto(`${listener.url}/test/fixtures/pm-automation.html`);
      const root = page.getByTestId('project-automation');
      await root.waitFor();
      assert.deepEqual(errors, []);
      await root.getByRole('button', { name: locale === 'zh-CN' ? '创建规则' : 'Create rule' }).click();
      await root.getByRole('alert').waitFor();
      // The first POST committed but its response was lost. Retry the same intent.
      await root.getByRole('button', { name: locale === 'zh-CN' ? '创建规则' : 'Create rule' }).click();
      const pause = root.getByRole('button', { name: locale === 'zh-CN' ? '暂停' : 'Pause', exact: true });
      assert.equal(creationAttempts, 2);
      await pause.click();
      await root.getByRole('button', { name: locale === 'zh-CN' ? '恢复' : 'Resume', exact: true }).waitFor();
      assert.equal(rules[0]!.enabled, false);
      await root.getByRole('button', { name: locale === 'zh-CN' ? '审阅草稿' : 'Review draft' }).click();
      const save = root.getByRole('button', { name: locale === 'zh-CN' ? '确认保存' : 'Confirm save' });
      await save.waitFor();
      assert.equal(saves, 0);
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: path.join(artifacts, `${locale}-${width}.png`), fullPage: true });
      }
      await save.click();
      await root.getByRole('alert').waitFor();
      assert.equal(await save.count(), 0);
      assert.equal(saves, 1);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => listener.server.close(error => error ? reject(error) : resolve()));
    await server.close(); await browser.close();
  }
});
