import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

test('schedule editor protects drafts through host refresh, dismissal and failed saves', async t => {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
  }).catch(() => null);
  if (!browser) return t.skip('Chromium/Edge unavailable');
  t.after(() => browser.close());
  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 23892, hmr: false, open: false },
    logLevel: 'error',
  });
  t.after(() => server.close());
  await server.listen();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  await page.goto(`${server.resolvedUrls!.local[0]}test/fixtures/schedule-editor.html`, {
    waitUntil: 'domcontentloaded', timeout: 30000,
  });
  const name = page.locator('input').first();
  const host = page.locator('select').first();
  const save = page.locator('button[type=submit]');
  const scrim = page.locator('.schedules-modal-scrim');
  const confirm = page.getByRole('alertdialog');
  await name.fill('Draft');
  await page.evaluate('window.disableHost()');
  await page.getByRole('alert').waitFor();
  assert.ok(await save.isDisabled());
  assert.ok(await host.locator('option[value=first]').isDisabled());
  await page.evaluate('window.refresh()');
  await page.waitForFunction(() => document.querySelector('option')?.textContent === 'first');
  assert.equal(await host.inputValue(), 'first');
  assert.equal(await name.inputValue(), 'Draft');
  assert.ok(await save.isDisabled());
  await host.selectOption('second');
  await page.keyboard.press('Escape');
  await confirm.waitFor();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await confirm.locator('button:focus').first().waitFor();
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state: 'hidden' });
  await scrim.click({ position: { x: 2, y: 2 } });
  await confirm.getByText('Keep editing').click();
  assert.equal(await name.inputValue(), 'Draft');
  await save.click();
  await page.locator('[aria-busy=true]').waitFor();
  await page.keyboard.press('Escape');
  await scrim.click({ position: { x: 2, y: 2 } });
  assert.ok(await save.isDisabled());
  assert.ok(await page.locator('.schedules-editor__head button').isDisabled());
  assert.equal(await confirm.count(), 0);
  assert.deepEqual(await page.evaluate('window.saves.map(({draft, id}) => [draft.hostId, draft.name, id])'),
    [['second', 'Draft', 'existing']]);
  await page.evaluate('window.fail()');
  await page.getByText('Request failed').waitFor();
  assert.equal(await name.inputValue(), 'Draft');
  await page.locator('.schedules-editor__head button').click();
  await confirm.getByText('Discard changes').click();
  await scrim.waitFor({ state: 'hidden' });
  await page.evaluate('window.create()');
  assert.equal(await name.inputValue(), '');
  assert.equal(await host.inputValue(), 'second');
  await name.fill('Changed');
  await name.clear();
  await page.locator('.schedules-editor__actions button[type=button]').click();
  await scrim.waitFor({ state: 'hidden' });
});

test('schedule preview and concurrent runs remain scoped to the selected host and row', async t => {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : undefined),
  }).catch(() => null);
  if (!browser) return t.skip('Chromium/Edge unavailable');
  t.after(() => browser.close());
  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 23893, hmr: false, open: false }, logLevel: 'error',
  });
  t.after(() => server.close());
  await server.listen();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => t.diagnostic(error.message));
  const schedules = ['first', 'second'].map(id => ({
    id, hostId: id, name: id, provider: 'codex', scheduleKind: 'cron', scheduleExpr: '0 8 * * *',
    enabled: true, prompt: 'Test', timezone: 'local',
  }));
  const pending = new Map<string, () => void>();
  const hold = (key: string) => new Promise<void>(resolve => pending.set(key, resolve));
  const imports: unknown[] = [];
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url());
    const hostId = url.searchParams.get('hostId');
    if (url.pathname.endsWith('/codex-automations')) {
      if (hostId === 'first') await hold('preview');
      return route.fulfill({ json: { hostId, previewVersion: `v-${hostId}`, items: [{
        id: `${hostId}-id`, name: `${hostId}-automation`, prompt: 'demo', cwds: [], status: 'ACTIVE',
      }] } });
    }
    if (url.pathname.endsWith('/import')) {
      imports.push(route.request().postDataJSON());
      return route.fulfill({ json: { imported: 1, updated: 0, skipped: 0 } });
    }
    if (url.pathname.endsWith('/run')) {
      const id = url.pathname.split('/').at(-2)!;
      await hold(id);
      return route.fulfill({ json: { schedule: schedules.find(s => s.id === id), run: { id, status: 'succeeded' } } });
    }
    if (url.pathname === '/api/schedules') return route.fulfill({ json: { schedules } });
    return route.abort();
  });
  await page.goto(`${server.resolvedUrls!.local[0]}test/fixtures/schedule-editor.html?list`, { timeout: 30000 });
  const panel = page.locator('.schedules-import-panel');
  await page.locator('[data-schedule-id="first"]').waitFor();
  await Promise.all([
    page.waitForRequest(/hostId=first/),
    page.locator('[data-schedules-import-toggle]').click(),
  ]);
  assert.ok(await panel.locator('.button--accent').isDisabled());
  await panel.locator('select').selectOption('second');
  await panel.getByText('second-automation').waitFor();
  const late = page.waitForResponse(/hostId=first/);
  pending.get('preview')!();
  await (await late).finished();
  await panel.locator('.button--accent').click();
  const confirm = page.getByRole('alertdialog');
  await confirm.getByRole('button', { name: 'Cancel' }).and(page.locator(':focus')).waitFor();
  assert.match(await confirm.innerText(), /second-automation/);
  await page.screenshot({ path: 'smoke-artifacts/schedules/review-390.png' });
  await page.keyboard.press('Escape');
  assert.deepEqual(imports, []);
  await panel.locator('.button--accent').click();
  await confirm.getByRole('button', { name: 'Confirm import' }).click();
  await panel.getByRole('status').waitFor();
  assert.deepEqual(imports, [{ hostId: 'second', ids: ['second-id'], previewVersion: 'v-second' }]);
  const run = (id: string) => page.locator(`[data-schedule-id="${id}"] .button--accent`);
  for (const { id } of schedules) {
    const requested = page.waitForRequest(`**/schedules/${id}/run`);
    await run(id).click();
    await requested;
  }
  assert.ok(await run('first').isDisabled());
  pending.get('first')!();
  await run('first').click({ trial: true });
  assert.ok(await run('second').isDisabled());
  pending.get('second')!();
  await page.locator('[data-schedule-runs="second"]').waitFor();
});
