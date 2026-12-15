import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';

test('review preview requires confirmation, invalidates edited previews and never replays unknown saves', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }), headless: true,
  });
  const listener = await listenOnEphemeralPort(() => http.createServer());
  const fixtureHttp = listener.server as http.Server;
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { middlewareMode: true, open: false, hmr: { server: fixtureHttp } }, logLevel: 'error' });
  fixtureHttp.on('request', server.middlewares);
  const artifacts = path.resolve('.artifacts/pm-reviews');
  fs.mkdirSync(artifacts, { recursive: true });
  try {
    for (const locale of ['en-US', 'zh-CN']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      let previews = 0, saves = 0, failSave = false;
      let lastInput: Record<string, unknown> = {};
      await page.route('**/api/**', async route => {
        const url = new URL(route.request().url());
        if (!url.pathname.startsWith('/api/')) return route.continue();
        const json = (body: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
        if (url.pathname.endsWith('/preview')) {
          previews++; lastInput = route.request().postDataJSON();
          return json({ previewId: `preview-${previews}`, previewDigest: 'digest', expectedDigest: 'old',
            path: 'docs/reviews/2026-12-01_2027-01-01_7e5f76c94a63.md',
            content: '# Review\nUpdated evidence', notes: lastInput.notes ?? 'Human note retained', changed: true,
            comparison: { before: '# Review\nPrevious evidence\nHuman notes remain.',
              after: '# Project review draft\n\n## Human-accepted tasks\n- Accepted task\n\n## Human notes\nHuman note retained' },
            summary: { acceptedTasks: [{ reference: 'sovrel-ref:v1:["project-a","work-item","markdown","MD-001"]', available: true }],
              metricChanges: [], blockers: [], artifacts: [], unavailable: [],
              diagnostics: ['okr_history_missing'] } });
        }
        if (url.pathname.endsWith('/save')) {
          saves++;
          assert.equal(route.request().postDataJSON().confirm, true);
          if (failSave) return route.abort('failed');
          return json({ saved: true, changed: true, path: 'docs/reviews/report.md', digest: 'saved' });
        }
        return json({});
      });
      await page.goto(`${listener.url}/test/fixtures/pm-reviews.html`);
      await page.getByTestId('review-preview').waitFor();
      assert.equal(await page.getByTestId('review-save').isDisabled(), true);
      await page.getByTestId('review-preview').click();
      await page.getByTestId('review-comparison').waitFor();
      assert.equal(saves, 0);
      assert.equal(await page.getByTestId('review-notes').inputValue(), 'Human note retained');
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await page.screenshot({ path: path.join(artifacts, `${locale}-${width}.png`), fullPage: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      }
      await page.getByTestId('review-notes').fill('Edited manual note');
      assert.equal(await page.getByTestId('review-save').isDisabled(), true);
      await page.getByTestId('review-preview').click();
      await page.getByTestId('review-comparison').waitFor();
      assert.equal(lastInput.notes, 'Edited manual note');
      await page.getByTestId('review-save').dblclick({ force: true });
      await page.getByRole('status').waitFor();
      assert.equal(saves, 1);
      await page.getByTestId('review-preview').click();
      await page.getByTestId('review-comparison').waitFor();
      failSave = true;
      await page.getByTestId('review-save').click();
      await page.getByRole('alert').waitFor();
      assert.equal(saves, 2);
      assert.equal(await page.getByTestId('review-save').isDisabled(), true);
      assert.equal(await page.getByTestId('review-notes').inputValue(), 'Edited manual note');
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => listener.server.close(error => error ? reject(error) : resolve()));
    await server.close(); await browser.close();
  }
});
