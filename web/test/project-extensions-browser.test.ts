import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { validatePluginManifest } from '../../server/src/plugins/schema.js';

test('project extension grants refresh sibling slots, revoke immediately and show invalid responses', { timeout: 90_000 }, async t => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(process.platform === 'win32' ? { channel: 'msedge' } : {}) });
  } catch (error) { t.skip(`Browser unavailable: ${String(error)}`); return; }
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 23070, open: false }, logLevel: 'error' });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    const manifest = JSON.parse(fs.readFileSync('examples/plugins/project-evidence/plugin.json', 'utf8'));
    const plugin = validatePluginManifest(manifest).plugin!;
    for (const locale of ['en-US', 'zh-CN']) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      let active = false;
      let malformed = false;
      await page.route('**/api/**', async route => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (request.method() === 'POST') active = !pathname.endsWith('/revoke');
        const grant = { grantId: 'grant', projectId: 'project', pluginId: plugin.id,
          namespace: plugin.namespace, permissions: plugin.permissions, manifestDigest: 'digest',
          status: active ? 'active' : 'revoked', grantedAt: 1, revokedAt: active ? null : 2, revision: 1 };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(
          malformed ? {} : { projectId: 'project', plugins: [plugin],
            grants: active ? [grant] : [], manifests: [{ pluginId: plugin.id, digest: 'digest' }] }) });
      });
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/project-extensions.html`);
      const grantLabel = locale === 'en-US' ? 'Authorize for this project' : '授权此项目';
      await page.getByTestId('project-extensions').waitFor().catch(async cause => {
        throw new Error(`${String(cause)}\n${errors.join('\n')}\n${await page.locator('body').innerText()}`);
      });
      await page.waitForTimeout(300);
      assert.deepEqual(errors, []);
      await page.getByRole('button', { name: grantLabel }).click();
      await page.locator('.project-extensions > article h3').filter({ hasText: 'Evidence overview' }).waitFor();
      const revokeLabel = locale === 'en-US' ? 'Revoke project access' : '撤销项目授权';
      await page.getByRole('button', { name: revokeLabel }).click();
      await page.locator('.project-extensions > article h3').filter({ hasText: 'Evidence overview' }).waitFor({ state: 'detached' });
      await page.getByRole('button', { name: grantLabel }).click();
      await page.locator('.project-extensions > article h3').filter({ hasText: 'Evidence overview' }).waitFor();
      await page.getByRole('button', { name: 'Switch user' }).click();
      const switchFrame = await page.evaluate(() => document.documentElement.dataset.switchFrame);
      assert.ok(switchFrame !== undefined);
      assert.equal(switchFrame.includes('Evidence overview'), false);
      await page.getByRole('button', { name: revokeLabel }).waitFor();
      malformed = true;
      await page.getByRole('button', { name: locale === 'en-US' ? 'Refresh' : '刷新' }).click();
      await page.getByRole('alert').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); await server.close(); }
});
