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
