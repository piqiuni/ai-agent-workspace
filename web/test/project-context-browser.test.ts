import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('context preview and correction fit bilingual mobile and desktop layouts', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19470, open: false }, logLevel: 'error' });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/project-context', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      const candidate = { ref: 'source', projectId: 'project', kind: 'document', scope: 'project', title: 'Research evidence',
        digest: 'digest', href: 'docs/research/evidence.md', excerpt: 'Reviewed evidence and its provenance.',
        disabled: false, correction: null, revision: 0 };
      await page.route('**/api/projects/project/pm/context/**', route => {
        if (route.request().url().includes('/search?')) return route.fulfill({ json: {
          candidates: [candidate], total: 1, diagnostics: { clippedSources: 1, limited: false },
        } });
        if (route.request().url().endsWith('/preview')) return route.fulfill({ json: {
          selection: { id: 'preview', projectId: 'project', text: 'Read-only evidence preview', budget: 6000, truncated: false },
        } });
        return route.fulfill({ json: { overlay: { revision: 1 } } });
      });
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/project-context.html`);
      await page.getByText('Research evidence', { exact: true }).waitFor();
      await page.getByLabel(locale === 'zh-CN' ? '记忆范围' : 'Memory scope').waitFor();
      await page.getByRole('checkbox').last().check();
      await page.getByRole('button', { name: locale === 'zh-CN' ? '预览引用' : 'Preview references' }).click();
      await page.getByText('Read-only evidence preview', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: `.artifacts/project-context/${locale}-${width}.png`, fullPage: true });
      await context.close();
    }
  } finally { await server.close(); await browser.close(); }
});
