import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { createHash } from 'node:crypto';
import { normalizeAcceptance, normalizeRegistration } from '../../server/src/pm/artifacts/requests';

test('artifacts localize filters and compare versions without executing preview markup', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
      ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }),
  });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19466, open: false }, logLevel: 'error' });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    fs.mkdirSync('.artifacts/pm-artifacts', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) for (const width of [390, 1280]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      await page.route('**/api/projects/project/pm/artifacts/versions/*/preview', route =>
        route.fulfill({ json: { availability: 'available', mode: 'text', bytes: 72,
          text: `<script>window.artifactExecuted=true</script>\n${route.request().url().includes('version-1') ? 'Previous' : 'Current'} evidence` } }));
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/plan-artifacts.html`);
      await page.getByTestId('plan-artifacts-tab').waitFor().catch(cause => {
        throw new Error(`Artifact fixture did not render: ${errors.join('; ')}`, { cause });
      });
      await page.getByRole('button', { name: /Release evidence/ }).first().click();
      await page.locator('.plan-artifacts__text').waitFor();
      await page.getByLabel(locale === 'zh-CN' ? '对比版本' : 'Compare version').selectOption('version-1');
      await page.locator('.plan-artifacts__text').nth(1).waitFor();
      assert.equal(await page.evaluate(() => (window as Window & { artifactExecuted?: boolean }).artifactExecuted), undefined);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.equal(await page.locator('body').innerText().then(text => text.includes('⟦')), false);
      assert.deepEqual(errors, []);
      await page.screenshot({ path: `.artifacts/pm-artifacts/${locale}-${width}.png`, fullPage: true });
      const form = page.locator('.plan-artifacts__register');
      for (const input of await form.locator('input').all()) await input.fill('prior-project');
      await form.locator('select').first().selectOption('artifact_fixture');
      await form.locator('select').last().selectOption('external');
      await page.locator('.plan-artifacts__detail textarea').fill('prior review');
      await page.locator('.plan-artifacts__detail input').fill('prior criterion');
      await form.getByRole('button').scrollIntoViewIfNeeded();
      assert.equal(await form.getByRole('button').isVisible(), true);
      await page.getByRole('button', { name: 'Switch project' }).click();
      await page.locator('.plan-artifacts__detail textarea').waitFor({ state: 'hidden' });
      for (const input of await form.locator('input').all()) assert.equal(await input.inputValue(), '');
      assert.equal(await form.locator('select').first().inputValue(), '');
      assert.equal(await form.locator('select').last().inputValue(), 'file');
      if (locale === 'en-US' && width === 1280) {
        await page.reload();
        const registerForm = page.locator('.plan-artifacts__register');
        await registerForm.getByLabel('Title', { exact: true }).fill('Unknown receipt');
        await registerForm.getByLabel('Workspace ID').fill('workspace');
        await registerForm.getByLabel('Relative path or external URL').fill('report.md');
        let posts = 0;
        let receipt: { kind: string; requestDigest: string; receipt: unknown } | null = null;
        await page.route('**/api/projects/project/pm/artifacts', async route => {
          if (route.request().method() !== 'POST') return route.fulfill({ json: { versions: [] } });
          posts++;
          const request = route.request().postDataJSON();
          receipt = { kind: 'register', requestDigest: createHash('sha256')
            .update(JSON.stringify(normalizeRegistration(request))).digest('hex'), receipt: { title: request.title } };
          await route.abort('failed');
        });
        await page.route('**/api/projects/project/pm/artifacts/operations/*?kind=register',
          route => route.fulfill({ json: { operation: null } }));
        await registerForm.getByRole('button').click();
        await page.getByRole('alert').waitFor();
        assert.equal(posts, 1);
        assert.equal(await registerForm.getByRole('button').isDisabled(), true);
        await page.reload();
        await page.getByRole('alert').waitFor();
        assert.equal(await registerForm.getByRole('button').isDisabled(), true);
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        assert.equal(posts, 1);
        // A mismatched receipt never clears the persisted intent.
        await page.route('**/api/projects/project/pm/artifacts/operations/*?kind=register',
          route => route.fulfill({ json: { operation: { ...receipt, requestDigest: 'wrong' } } }));
        await page.reload();
        await page.getByRole('alert').waitFor();
        assert.equal(await registerForm.getByRole('button').isDisabled(), true);
        await page.route('**/api/projects/project/pm/artifacts/operations/*?kind=register',
          route => route.fulfill({ json: { operation: receipt } }));
        await page.reload();
        await registerForm.getByRole('button').waitFor();
        await page.waitForFunction(() => !(document.querySelector('.plan-artifacts__register button') as HTMLButtonElement).disabled);
        assert.equal(posts, 1);
        // A delayed refresh from the old project must never replace the new list.
        let release: (() => void) | undefined;
        const delayed = new Promise<void>(resolve => { release = resolve; });
        let started: (() => void) | undefined;
        const requested = new Promise<void>(resolve => { started = resolve; });
        await page.route('**/api/projects/project/pm/artifacts', async route => {
          started!(); await delayed;
          await route.fulfill({ json: { versions: [{ versionId: 'late', title: 'OLD PROJECT LEAK' }] } });
        });
        await page.getByRole('button', { name: 'Refresh', exact: true }).click();
        await requested;
        await page.getByRole('button', { name: 'Switch project' }).click();
        release!();
        await page.waitForLoadState('networkidle');
        assert.equal(await page.getByText('OLD PROJECT LEAK').count(), 0);
        await page.reload();
        let reviews = 0;
        await page.route('**/api/projects/project/pm/artifacts/acceptance', route => {
          reviews++;
          const request = route.request().postDataJSON();
          receipt = { kind: 'acceptance', requestDigest: createHash('sha256')
            .update(JSON.stringify(normalizeAcceptance(request))).digest('hex'), receipt: { eventId: 'receipt' } };
          return route.abort('failed');
        });
        await page.route('**/api/projects/project/pm/artifacts/operations/*?kind=acceptance',
          route => route.fulfill({ json: { operation: null } }));
        await page.getByRole('button', { name: /Release evidence/ }).first().click();
        const accept = page.getByRole('button', { name: 'Accept this version', exact: true });
        await page.locator('.plan-artifacts__text').waitFor();
        await accept.click();
        await page.getByRole('alert').waitFor();
        assert.equal(reviews, 1);
        assert.equal(await accept.isDisabled(), true);
        await page.reload();
        await page.getByRole('alert').waitFor();
        await page.getByRole('button', { name: /Release evidence/ }).first().click();
        assert.equal(await accept.isDisabled(), true);
        assert.equal(reviews, 1);
        await page.route('**/api/projects/project/pm/artifacts/operations/*?kind=acceptance',
          route => route.fulfill({ json: { operation: receipt } }));
        await page.reload();
        await page.waitForFunction(() => !(document.querySelector('.plan-artifacts__register button') as HTMLButtonElement).disabled);
        assert.equal(reviews, 1);
        await page.route('**/api/projects/project/pm/artifacts', async route => {
          posts++;
          await route.fulfill({ status: 201, json: { version: { title: 'Stored' } } });
        });
        await page.route('**/api/projects/project/pm/artifacts/operations/*?kind=register',
          route => route.fulfill({ status: 403, json: { error: { message: 'Receipt forbidden' } } }));
        await registerForm.getByLabel('Title', { exact: true }).fill('Stored response');
        await registerForm.getByLabel('Workspace ID').fill('workspace');
        await registerForm.getByLabel('Relative path or external URL').fill('report.md');
        await registerForm.getByRole('button').click();
        await page.getByRole('alert').waitFor();
        assert.equal(await registerForm.getByRole('button').isDisabled(), true);
        await page.reload();
        await page.getByRole('alert').waitFor();
        assert.equal(await registerForm.getByRole('button').isDisabled(), true);
        assert.equal(posts, 2);
        await page.evaluate(() => localStorage.clear());
        await page.addInitScript(() => {
          Storage.prototype.setItem = () => { throw new Error('storage unavailable'); };
        });
        await page.reload();
        await registerForm.getByLabel('Title', { exact: true }).fill('Storage blocked');
        await registerForm.getByLabel('Workspace ID').fill('workspace');
        await registerForm.getByLabel('Relative path or external URL').fill('report.md');
        await registerForm.getByRole('button').click();
        await page.getByRole('alert').waitFor();
        assert.equal(posts, 2);
      }
      await context.close();
    }
  } finally { await browser.close(); await server.close(); }
});
