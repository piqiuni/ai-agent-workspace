import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('overview and detail preserve drafts across conflict, refresh and unknown outcomes', { timeout: 120_000 }, async t => {
  let browser;
  try {
    browser = await chromium.launch({ headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } :
        process.env.PLAYWRIGHT_CHANNEL || process.platform === 'win32'
          ? { channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' } : {}) });
  } catch (error) { t.skip(`Browser unavailable: ${String(error)}`); return; }
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19455, open: false }, logLevel: 'error' });
  try { await server.listen(); } catch (error) { await browser.close(); await server.close(); throw error; }
  const address = server.httpServer!.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/test/fixtures/plan-overview.html`;
  fs.mkdirSync('.artifacts/plan-overview', { recursive: true });
  try {
    for (const locale of ['en-US', 'zh-CN']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      let item = { id: 'MD-001', ref: 'MD-001', title: 'Inspect regression', type: 'task',
        status: 'blocked', phase: null, priority: 'p1', ownerFiles: ['web/**'], dependsOn: [],
        parentRef: null, githubIssue: null, dod: [{ text: 'Review evidence', checked: false }],
        body: 'Original description', updatedAt: 1, contentDigest: 'digest-1' };
      let fault: 'conflict' | 'unknown' | 'none' = 'conflict';
      let writes = 0;
      let empty = false;
      let receiptRelease: (() => void) | undefined;
      let holdReceipt = false;
      let github = false;
      let failLoad = false;
      let receiptConflict = false;
      let startWrites = 0;
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      await page.route('**/api/**', async route => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        const json = (body: unknown, status = 200) => route.fulfill({
          status, contentType: 'application/json', body: JSON.stringify(body),
        });
        if (pathname.endsWith('/config')) return json({ config: {
          projectId: 'project', mode: github ? 'github' : 'markdown', mdRoot: '.sovrel', githubRepo: 'org/repo',
        } });
        if (pathname === '/api/projects') return json({ projects: [{
          id: 'project', name: 'Project', workspaces: [{ id: 'workspace', hostId: 'local', cwd: '/project' }],
        }] });
        if (pathname.endsWith('/wave-check')) return json({ items: [item], conflicts: [] });
        if (pathname.endsWith('/start-work')) {
          startWrites++;
          const payload = request.postDataJSON();
          assert.equal(payload.workspaceId, 'workspace');
          assert.equal(payload.mode, 'worktree');
          assert.match(payload.operationId, /^start-work_[0-9a-f-]+$/);
          assert.ok(payload.branchName);
          const saved = await page.evaluate(() => Object.entries(sessionStorage)
            .find(([key]) => key.startsWith('pm-start:'))?.[1]);
          assert.deepEqual(JSON.parse(saved!).request, payload);
          return locale === 'en-US' ? route.abort('failed') :
            json({ error: { code: 'operation_outcome_unknown', message: 'Inspect Run before starting again' } }, 409);
        }
        if (pathname.endsWith('/capabilities')) return json({ capabilities: {
          markdown: { available: true, mdRoot: '.sovrel', hasRoadmap: false },
          github: { available: false, authenticated: false, missingScopes: [] },
        } });
        if (pathname.endsWith('/board')) return json({ items: empty ? [] : [item], conflicts: [] });
        if (pathname.endsWith('/phases')) return json({ phases: [] });
        if (pathname.endsWith('/docs')) return json({ docs: [] });
        if (pathname.endsWith('/runs')) return json({ runs: empty ? [] : [1, 2].map(index => ({
          id: `run-${index}`, nativeRef: item.ref, state: index === 1 ? 'completed' : 'outcome_unknown',
          hostId: 'local', provider: 'codex', availability: 'reachable', workspaceValidity: 'valid',
          worktreeValidity: 'unknown', createdAt: index,
        })) });
        if (pathname.includes('/runs/run-')) return json({ events: [{ id: 'event', state: 'completed', at: 1, source: 'turn:fixture' }] });
        if (pathname.includes('/items/')) {
          if (request.method() === 'GET' && failLoad) return json({ error: { message: 'Detail unavailable' } }, 503);
          if (pathname.endsWith('/comments') && request.method() === 'POST') {
            writes++;
            if (holdReceipt) await new Promise<void>(resolve => { receiptRelease = resolve; });
            if (receiptConflict) return json({ error: { code: 'revision_conflict', message: 'Revision conflict' } }, 409);
            return json({ item, bindings: [] });
          }
          if (request.method() === 'PATCH') {
            writes++;
            const body = request.postDataJSON();
            if (fault === 'unknown') return route.abort('failed');
            if (fault === 'conflict') {
              item = { ...item, title: 'External edit', contentDigest: 'digest-2', updatedAt: 2 };
              return json({ error: { code: 'revision_conflict', message: 'Revision conflict' } }, 409);
            }
            assert.equal(body.expectedDigest, item.contentDigest);
            item = { ...item, ...body, contentDigest: 'digest-3', updatedAt: 3 };
          }
          return json({ item, bindings: [] });
        }
        return json({});
      });
      await page.goto(url);
      await page.getByTestId('plan-overview').waitFor({ timeout: 15000 }).catch(async cause => {
        throw new Error(`${String(cause)}\n${errors.join('\n')}\n${await page.locator('body').innerText()}`);
      });
      empty = true;
      await page.reload();
      await page.getByTestId('plan-overview').waitFor();
      await page.screenshot({ path: `.artifacts/plan-overview/${locale}-overview.png`, fullPage: true });
      assert.equal(await page.locator('.plan-overview-row').count(), 0);
      empty = false;
      await page.reload();
      await page.getByTestId('plan-overview').waitFor();
      const opener = page.locator('.plan-overview-row').filter({ hasText: 'Inspect regression' }).first();
      await opener.click();
      await page.waitForURL(value => value.searchParams.has('pmItem'));
      await page.goBack();
      await page.getByTestId('issue-detail-pane').waitFor({ state: 'detached' });
      await page.goForward();
      await page.getByTestId('edit-title').waitFor();
      await page.getByTestId('edit-title').fill('Retained draft');
      await page.locator('.plan-item-editor button[type=submit]').click();
      await page.getByTestId('edit-conflict').waitFor();
      await page.screenshot({ path: `.artifacts/plan-overview/${locale}-conflict.png`, fullPage: true });
      assert.equal(await page.getByTestId('edit-title').inputValue(), 'Retained draft');
      assert.match(await page.getByTestId('edit-conflict').innerText(), /External edit/);
      assert.equal(await page.locator('.plan-run-row').count(), 2);
      await page.locator('.plan-run-row details').first().locator('summary').click();
      await page.getByText('turn:fixture', { exact: true }).waitFor();
      await page.screenshot({ path: `.artifacts/plan-overview/${locale}-events.png`, fullPage: true });
      await page.reload();
      await page.getByTestId('edit-conflict').waitFor();
      assert.equal(await page.getByTestId('edit-title').inputValue(), 'Retained draft');
      await page.getByTestId('edit-conflict').locator('button').click();
      fault = 'none';
      await page.locator('.plan-item-editor button[type=submit]').click();
      await page.waitForFunction(() => document.querySelector('h2#issue-detail-title')?.textContent === 'Retained draft');
      assert.equal(item.status, 'blocked');
      await page.getByTestId('detail-start-work-btn').click();
      await page.getByTestId('start-work-workspace').waitFor();
      assert.equal(await page.getByTestId('start-work-confirm-btn').isDisabled(), true);
      await page.getByTestId('start-work-workspace').selectOption('workspace');
      await page.screenshot({ path: `.artifacts/plan-overview/${locale}-start.png`, fullPage: true });
      assert.equal(await page.getByTestId('start-work-confirm-btn').isDisabled(), false);
      await page.getByTestId('issue-start-work-modal').locator('header button').click();
      await page.locator('.plan-overview-row').filter({ hasText: 'Retained draft' }).first().click();
      await page.getByTestId('edit-title').waitFor();
      for (const width of [360, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await page.screenshot({ path: `.artifacts/plan-overview/${locale}-${width}.png`, fullPage: true });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      }
      // Status and DoD conflicts retain the editor and require explicit comparison.
      fault = 'conflict';
      await page.getByTestId('detail-status-select').selectOption('ready');
      await page.getByTestId('edit-conflict').waitFor();
      assert.equal(await page.getByTestId('edit-title').inputValue(), 'Retained draft');
      await page.getByTestId('edit-conflict').locator('button').click();
      await page.getByTestId('edit-title').fill('External edit');
      await page.getByTestId('detail-dod-section').getByRole('checkbox').click();
      await page.getByTestId('edit-conflict').waitFor();
      assert.equal(await page.getByTestId('detail-dod-section').getByRole('checkbox').getAttribute('aria-checked'), 'false');
      await page.getByTestId('edit-conflict').locator('button').click();
      await page.getByTestId('detail-toggle-receipt-btn').click();
      const receipt = page.getByTestId('detail-receipt-form');
      await receipt.locator('textarea').fill('Receipt draft retained');
      await receipt.locator('input').nth(0).fill('feat/evidence');
      receiptConflict = true;
      await page.getByTestId('detail-receipt-submit-btn').click();
      await page.getByTestId('edit-conflict').waitFor();
      assert.equal(await receipt.locator('textarea').inputValue(), 'Receipt draft retained');
      await page.getByTestId('edit-conflict').locator('button').click();
      receiptConflict = false;
      holdReceipt = true;
      await page.getByTestId('detail-receipt-submit-btn').click();
      await receipt.locator('fieldset:disabled').waitFor();
      assert.equal(await receipt.locator('textarea').isDisabled(), true);
      const pending = await page.evaluate(() => Object.entries(sessionStorage)
        .filter(([key]) => key.startsWith('pm-detail:')).map(([, value]) => JSON.parse(value)));
      assert.equal(pending[0].unknown, true);
      assert.equal(pending[0].receipt.summary, 'Receipt draft retained');
      await page.reload();
      await page.getByTestId('detail-receipt-form').waitFor();
      assert.equal(await page.getByTestId('detail-receipt-form').locator('textarea').inputValue(), 'Receipt draft retained');
      assert.equal(await page.getByTestId('detail-receipt-submit-btn').isDisabled(), true);
      receiptRelease?.();
      holdReceipt = false;
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await page.getByTestId('edit-body').waitFor();
      // Opening from an initial board snapshot must not enable writes after a failed detail fetch.
      await page.locator('.plan-detail-pane__head button').click();
      failLoad = true;
      await page.locator('.plan-overview-row').filter({ hasText: 'External edit' }).first().click();
      await page.getByTestId('issue-detail-pane').getByRole('alert').waitFor();
      assert.equal(await page.getByTestId('edit-title').isDisabled(), true);
      assert.equal(await page.getByTestId('detail-status-select').isDisabled(), true);
      assert.equal(await page.getByTestId('detail-start-work-btn').isDisabled(), true);
      failLoad = false;
      await page.reload();
      await page.getByTestId('edit-body').waitFor();
      fault = 'none';
      await page.getByTestId('edit-title').fill('Retained draft');
      await page.locator('.plan-item-editor button[type=submit]').click();
      await page.waitForFunction(() => document.querySelector('h2#issue-detail-title')?.textContent === 'Retained draft');
      fault = 'unknown';
      await page.getByTestId('edit-body').fill('Unknown retained body');
      await page.locator('.plan-item-editor button[type=submit]').click();
      await page.waitForFunction(() => (document.querySelector('.plan-item-editor button[type=submit]') as HTMLButtonElement)?.disabled);
      await page.reload();
      await page.getByTestId('edit-body').waitFor();
      assert.equal(await page.getByTestId('edit-body').inputValue(), 'Unknown retained body');
      assert.equal(await page.locator('.plan-item-editor button[type=submit]').isDisabled(), true);
      assert.equal(writes, 8);
      await page.locator('.plan-detail-pane__head button').click();
      await page.getByRole('alertdialog').locator('button').last().click();
      await page.locator('.plan-overview-row').filter({ hasText: 'Retained draft' }).first().click();
      await page.getByTestId('edit-body').waitFor();
      await page.waitForFunction(() => (document.querySelector('[data-testid=edit-body]') as HTMLTextAreaElement)?.value === 'Unknown retained body');
      assert.equal(await page.getByTestId('edit-body').inputValue(), 'Unknown retained body');
      assert.equal(await page.locator('.plan-item-editor button[type=submit]').isDisabled(), true);
      // Start intent survives closing, reopening and reloading without another POST.
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await page.getByTestId('detail-start-work-btn').click();
      await page.getByTestId('start-work-workspace').selectOption('workspace');
      await page.getByTestId('start-work-confirm-btn').click();
      await page.getByTestId('issue-start-work-modal').getByRole('alert').first().waitFor();
      assert.equal(await page.getByTestId('start-work-confirm-btn').isDisabled(), true);
      await page.getByTestId('issue-start-work-modal').locator('header button').click();
      await page.locator('.plan-overview-row').filter({ hasText: 'Retained draft' }).first().click();
      await page.getByTestId('detail-start-work-btn').click();
      await page.getByTestId('start-work-confirm-btn').waitFor();
      assert.equal(await page.getByTestId('start-work-confirm-btn').isDisabled(), true);
      await page.reload();
      await page.locator('.plan-overview-row').filter({ hasText: 'Retained draft' }).first().click();
      await page.getByTestId('detail-start-work-btn').click();
      await page.getByTestId('start-work-confirm-btn').waitFor();
      assert.equal(await page.getByTestId('start-work-confirm-btn').isDisabled(), true);
      assert.equal(await page.getByTestId('start-work-branch-input').isDisabled(), true);
      assert.equal(startWrites, 1);
      await page.getByTestId('issue-start-work-modal').locator('header button').click();
      await page.locator('.plan-overview-row').filter({ hasText: 'Retained draft' }).first().click();
      await page.getByTestId('edit-title').waitFor();
      await page.getByTestId('edit-title').fill('Storage failure draft');
      const beforeStorageFailure = writes;
      await page.evaluate(() => {
        Storage.prototype.setItem = function () { throw new DOMException('Storage unavailable', 'QuotaExceededError'); };
      });
      await page.locator('.plan-item-editor button[type=submit]').click();
      await page.getByTestId('edit-title').waitFor();
      assert.equal(await page.locator('.plan-item-editor button[type=submit]').isDisabled(), true);
      assert.equal(writes, beforeStorageFailure);
      await page.reload();
      await page.getByTestId('edit-title').waitFor();
      await page.evaluate(() => {
        const key = `pm-detail:${JSON.stringify(['fixture', 'project', 'markdown', 'MD-001'])}`;
        sessionStorage.setItem(key, '{invalid');
      });
      await page.reload();
      await page.getByTestId('edit-title').waitFor();
      assert.equal(await page.getByTestId('edit-title').isDisabled(), true);
      assert.equal(await page.getByTestId('detail-start-work-btn').isDisabled(), true);
      assert.equal(writes, beforeStorageFailure);
      github = true;
      await page.reload();
      await page.getByTestId('issue-detail-pane').waitFor({ state: 'detached' });
      await page.locator('.plan-floating-toast[role=alert]').waitFor();
      assert.deepEqual(errors, []);
      await context.close();
    }
  } finally { await server.close(); await browser.close(); }
});
