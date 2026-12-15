import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';
import { validatePluginManifest } from '../../server/src/plugins/schema.js';

test('research page uses only authorized local projections and removes all data on revoke/project switch',
  { timeout: 90_000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }) });
  const listener = await listenOnEphemeralPort(createHttpServer);
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { middlewareMode: true, hmr: { server: listener.server } }, logLevel: 'error' });
  listener.server.on('request', server.middlewares);
  try {
    const plugin = validatePluginManifest(JSON.parse(fs.readFileSync(
      'examples/plugins/research/plugin.json', 'utf8'))).plugin!;
    for (const locale of ['en-US', 'zh-CN']) {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let authorized = false;
      const searches: string[] = [];
      await page.route('**/api/**', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (!url.pathname.startsWith('/api/')) return route.continue();
        assert.ok(url.pathname.startsWith('/api/projects/'));
        const projectId = url.pathname.split('/')[3]!;
        if (url.pathname.includes('/context/search')) {
          assert.equal(projectId, 'research');
          assert.equal(authorized, true);
          assert.equal(request.method(), 'GET');
          searches.push(url.searchParams.get('q')!);
          const paper = url.searchParams.get('q') === 'research-paper';
          return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
            candidates: [{ projectId, ref: 'context:fixture', title: paper ? 'Sample paper' : 'Sample report',
              excerpt: paper ? 'Reading status: reading' : 'Report: experiments/retrieval-baseline.md',
              href: paper ? 'literature.md' : 'experiment.md', disabled: false }],
            total: 1, diagnostics: {},
          }) });
        }
        if (request.method() === 'POST') authorized = !url.pathname.endsWith('/revoke');
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
          projectId, plugins: [plugin], manifests: [{ pluginId: plugin.id, digest: 'digest' }],
          grants: authorized && projectId === 'research' ? [{
            grantId: 'grant', projectId, pluginId: plugin.id, namespace: plugin.namespace,
            permissions: plugin.permissions, manifestDigest: 'digest', status: 'active',
            grantedAt: 1, revokedAt: null, revision: 1,
          }] : [],
        }) });
      });
      await page.goto(`${listener.url}/test/fixtures/research-plugin.html`);
      const grant = locale === 'en-US' ? 'Authorize for this project' : '授权此项目';
      const revoke = locale === 'en-US' ? 'Revoke project access' : '撤销项目授权';
      await page.getByRole('button', { name: grant }).waitFor();
      assert.equal(searches.length, 0);
      await page.getByRole('button', { name: grant }).click();
      await page.getByText('Reading status: reading', { exact: true }).waitFor();
      await page.getByText('Report: experiments/retrieval-baseline.md', { exact: true }).waitFor();
      fs.mkdirSync('.artifacts/research-plugin', { recursive: true });
      await page.waitForFunction(() => document.querySelectorAll('.project-context-page pre').length === 2);
      await page.evaluate(() => new Promise<void>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await page.getByText('Reading status: reading', { exact: true }).waitFor();
      await page.screenshot({ path: `.artifacts/research-plugin/${locale}-mobile.png`, fullPage: true });
      await page.locator('.project-extensions').filter({ has: page.locator('.project-context-page') })
        .screenshot({ path: `.artifacts/research-plugin/${locale}-mobile-projections.png` });
      await page.setViewportSize({ width: 1440, height: 1000 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      await page.screenshot({ path: `.artifacts/research-plugin/${locale}-desktop.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('checkbox').click();
      await page.getByRole('button', { name: locale === 'en-US' ? 'Disable globally' : '全局禁用',
        exact: true }).click();
      await page.getByText('Reading status: reading', { exact: true }).waitFor({ state: 'hidden' });
      const disabledSearchCount = searches.length;
      await page.getByRole('checkbox').check();
      await page.getByText('Reading status: reading', { exact: true }).waitFor();
      assert.ok(searches.length > disabledSearchCount);
      await page.getByRole('button', { name: 'Switch project' }).click();
      await page.getByRole('button', { name: grant }).waitFor();
      assert.equal(await page.getByText('Reading status: reading', { exact: true }).count(), 0);
      assert.ok(searches.every(query => ['research-paper', 'research-experiment'].includes(query)));
      await page.getByRole('button', { name: 'Switch project' }).click();
      await page.getByText('Reading status: reading', { exact: true }).waitFor();
      await page.getByRole('button', { name: revoke }).click();
      await page.getByRole('button', { name: grant }).waitFor();
      assert.equal(await page.getByText('Reading status: reading', { exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close(); await server.close();
    await new Promise<void>(resolve => listener.server.close(() => resolve()));
  }
});
