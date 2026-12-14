import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('Agent preview localizes, wraps long changes and never replays unknown dispatch', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true, channel: process.platform === 'win32' ? 'msedge' : 'chrome' });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19467, open: false }, logLevel: 'error' });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/pm-agent', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      const proposal = { id: 'proposal_123', digest: 'safe-digest', projectId: 'project',
        projectName: 'Local research project', provider: 'codex', intent: 'breakdown',
        expiresAt: Date.now() + 600000, host: { name: 'Local workstation' },
        actions: [{ kind: 'create', input: { title: 'Review evidence', body: 'x'.repeat(180) } }],
        conflicts: [], warnings: [] };
      await page.route('**/api/projects/project/pm/agent/preview', route => route.fulfill({ json: { proposal } }));
      let dispatches = 0;
      await page.route('**/api/projects/project/pm/agent/confirm', route => {
        dispatches++; return route.abort('failed');
      });
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/pm-agent.html`);
      await page.locator('summary').click();
      await page.locator('textarea').fill('{"provider":"codex","intent":"breakdown","actions":[]}');
      await page.getByRole('button', { name: locale === 'zh-CN' ? '预览' : 'Preview', exact: true }).click();
      await page.locator('.pm-agent-preview').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: `.artifacts/pm-agent/${locale}-${width}.png`, fullPage: true });
      const confirm = locale === 'zh-CN' ? '确认变更' : 'Confirm changes';
      await page.getByRole('button', { name: confirm }).click();
      await page.getByRole('alert').waitFor();
      assert.equal(dispatches, 1);
      await page.getByRole('button', { name: locale === 'zh-CN' ? '预览' : 'Preview', exact: true }).click();
      await page.getByRole('button', { name: confirm }).click();
      assert.equal(dispatches, 1);
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await server.close(); await browser.close(); }
});
