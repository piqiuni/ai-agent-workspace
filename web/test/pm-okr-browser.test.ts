import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium, type Page } from 'playwright-core';
import { parseOkrDocument } from '../../server/src/pm/okr/parser';

const content = `# 2027 Q1 OKR
domain: Quality
## O-1 Retrieval
### KR-1 Evaluate
- kind: count
- baseline: 0
- target: 10
- current: 0
- dependsOn:
  - 'sovrel-ref:v1:["a","work-item","markdown","MD-001"]'
  - 'sovrel-ref:v1:["b","work-item","markdown","MD-001"]'
`;
const document = parseOkrDocument({ projectId: 'a', relativePath: 'docs/okr/q1.md', content });
const archived = { ...document, path: 'docs/okr/old.md', cycle: '2026 Q4', archived: true };
const unmeasured = { ...document, projectId: 'b', domain: 'Research', objectives: document.objectives.map(objective => ({
  ...objective, title: 'Unmeasured research', keyResults: objective.keyResults.map(kr => ({
    ...kr, projectId: 'b', current: null, dependsOn: [], measurement: {
      state: 'unmeasured' as const, ratio: null, percentage: null, diagnostics: [],
    },
  })),
})) };

test('OKR browser filters, navigation, conflict drafts and unknown write fences', { timeout: 180_000 }, async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
      : { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }),
  });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19458, open: false }, logLevel: 'error' });
  let writes = 0;
  let outcome: 'conflict' | 'unknown' = 'conflict';
  let scanIssue: 'empty' | 'duplicate' | null = null;
  const route = async (page: Page) => {
    await page.route('**/api/projects/**', async request => {
      const url = new URL(request.request().url());
      if (url.pathname.endsWith('/okr/evidence')) {
        writes++;
        const body = request.request().postDataJSON();
        assert.equal(body.path, document.path);
        assert.equal(body.expectedDigest, document.digest);
        assert.equal(body.event.projectId, 'a');
        if (outcome === 'unknown') { await request.abort('failed'); return; }
        await request.fulfill({ status: 409, json: { error: 'changed', code: 'revision_conflict' } });
      } else if (url.pathname.endsWith('/okr')) {
        const affected = url.pathname.includes('/a/');
        await request.fulfill({ json: {
          documents: affected ? scanIssue === 'empty' ? [] : scanIssue === 'duplicate'
            ? [document, { ...document, path: 'docs/okr/duplicate.md' }] : [document, archived] : [unmeasured],
          diagnostics: affected && scanIssue ? [scanIssue === 'empty'
            ? 'unreadable:docs/okr/q1.md' : 'duplicate_kr_identity:2027-Q1:KR-1'] : [],
        } });
      } else if (url.pathname.endsWith('/config')) {
        await request.fulfill({ json: { config: { mode: 'markdown' } } });
      } else if (url.pathname.includes('/items/')) {
        await request.fulfill({ json: { item: { ref: 'MD-001' }, bindings: [] } });
      } else await request.fulfill({ status: 404, json: { error: 'missing' } });
    });
  };
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    const url = `http://127.0.0.1:${address.port}/test/fixtures/plan-okr.html`;
    fs.mkdirSync('.artifacts/pm-okr', { recursive: true });
    for (const locale of ['en-US', 'zh-CN']) {
      for (const width of [390, 1280]) {
        const context = await browser.newContext({ viewport: { width, height: 900 } });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', error => errors.push(error.message));
        await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
        await route(page);
        await page.goto(url);
        await page.locator('.pm-okr__document').first().waitFor();
        assert.equal(await page.locator('.pm-okr__document').count(), 2);
        assert.match(await page.locator('.pm-okr__metrics').first().innerText(), /0/);
        assert.match(await page.locator('.pm-okr__document').nth(1).innerText(), /Not measured|未测量/);
        for (const id of ['a', 'b']) {
          await page.locator(`[data-project-id="${id}"]`).click();
          await page.waitForFunction(expected => document.querySelector('[data-testid="selected-task"]')?.textContent === expected, `${id}/MD-001`);
        }
        await page.locator('input[type="checkbox"]').check();
        assert.equal(await page.locator('.pm-okr__document').count(), 3);
        await page.locator('.pm-okr__filters select').nth(1).selectOption('2026 Q4');
        assert.equal(await page.locator('.pm-okr__document').count(), 1);
        await page.locator('.pm-okr__filters select').nth(1).selectOption('');
        await page.locator('input[type="checkbox"]').uncheck();
        await page.locator('.pm-okr__filters select').nth(2).selectOption('Research');
        assert.equal(await page.locator('.pm-okr__document').count(), 1);
        await page.locator('.pm-okr__filters select').nth(2).selectOption('');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        assert.deepEqual(errors, []);
        assert.equal((await page.locator('body').innerText()).includes('⟦'), false);
        await page.screenshot({ path: `.artifacts/pm-okr/${locale}-${width}.png`, fullPage: true });
        await page.getByTestId('revoke-project').click();
        assert.equal(await page.locator('[data-project-id="b"]').count(), 0);
        assert.equal((await page.locator('.pm-okr').innerText()).includes('Beta'), false);
        await context.close();
      }
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'en-US'));
    await route(page);
    await page.goto(url);
    await page.getByRole('button', { name: 'Record measurement', exact: true }).first().click();
    await page.getByLabel('Value', { exact: true }).fill('3');
    await page.getByLabel('Evidence source', { exact: true }).fill('audit');
    await page.getByLabel('Note', { exact: true }).fill('retained draft');
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    assert.match(await page.locator('.pm-okr__preview').innerText(), /a \/ docs\/okr\/q1.md/);
    await page.getByRole('button', { name: 'Confirm record', exact: true }).click();
    await page.getByText('Document changed.', { exact: false }).waitFor();
    assert.equal(writes, 1);
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('.pm-okr__header button')?.hasAttribute('disabled'));
    await page.getByRole('button', { name: 'Record measurement', exact: true }).first().click();
    assert.equal(await page.getByLabel('Value', { exact: true }).inputValue(), '3');
    assert.equal(await page.getByLabel('Note', { exact: true }).inputValue(), 'retained draft');
    outcome = 'unknown';
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm record', exact: true }).click();
    await page.getByText('Record outcome unknown.', { exact: false }).waitFor();
    assert.equal(writes, 2);
    await page.reload();
    await page.getByText('Record outcome unknown.', { exact: false }).waitFor();
    assert.equal(await page.locator('.pm-okr__editor button').first().isDisabled(), true);
    assert.equal(writes, 2);
    await context.close();
    const scanContext = await browser.newContext();
    const scanPage = await scanContext.newPage();
    await scanPage.addInitScript(() => localStorage.setItem('codex.prefs.locale', 'en-US'));
    await route(scanPage);
    scanIssue = 'empty';
    await scanPage.goto(url);
    await scanPage.getByTestId('okr-scan-failure').waitFor();
    await scanPage.locator('.pm-okr__filters select').first().selectOption('a');
    assert.equal(await scanPage.getByText('No objectives in this selection', { exact: true }).count(), 0);
    scanIssue = 'duplicate';
    await scanPage.reload();
    await scanPage.getByTestId('okr-scan-failure').waitFor();
    const recordButtons = scanPage.getByRole('button', { name: 'Record measurement', exact: true });
    assert.equal(await recordButtons.count(), 3);
    assert.equal(await recordButtons.nth(0).isDisabled(), true);
    assert.equal(await recordButtons.nth(1).isDisabled(), true);
    assert.equal(await recordButtons.nth(2).isEnabled(), true);
    assert.equal(writes, 2);
    await scanContext.close();
  } finally { await browser.close(); await server.close(); }
});
