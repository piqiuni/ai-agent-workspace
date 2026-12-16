import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('hydrated message collection: selection, cancel, one submit, draft isolation, permission recovery and inbox', { timeout: 120_000 }, async () => {
  const browser = await chromium.launch({
    ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } :
      { channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') }),
    headless: true,
  });
  const server = await createServer({ configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19454, open: false }, logLevel: 'error' });
  try { await server.listen(); } catch (error) { await server.close(); await browser.close(); throw error; }
  const address = server.httpServer!.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/test/fixtures/chat-intake.html`;
  const artifactDir = path.resolve('.artifacts/chat-intake');
  fs.mkdirSync(artifactDir, { recursive: true });
  const errors: string[] = [];
  try {
    for (const locale of ['en-US', 'zh-CN']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      let fault: 'none' | 'denied' | 'offline' = 'none';
      const submitted: Array<{ url: string; body: Record<string, unknown> }> = [];
      const existing = { id: 'existing', ref: 'PM-0099', title: 'Existing task', status: 'ready',
        type: 'task', body: 'Original task body', dod: [], ownerFiles: [], dependencies: [], labels: [], updatedAt: 1 };
      let items = [existing];
      await page.addInitScript(value => localStorage.setItem('codex.prefs.locale', value), locale);
      await page.route('**/api/**', async route => {
        const request = route.request();
        const requestUrl = new URL(request.url());
        if (!requestUrl.pathname.startsWith('/api/')) return route.continue();
        const json = (body: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (requestUrl.pathname.endsWith('/board')) return json({ items, conflicts: [] });
        if (requestUrl.pathname.endsWith('/chat-intake')) {
          const body = request.postDataJSON() as Record<string, unknown>;
          submitted.push({ url: requestUrl.pathname, body });
          if (fault === 'offline') return route.abort('failed');
          if (fault === 'denied') return json({ error: 'Permission denied', code: 'forbidden', operationId: body.operationId, details: {} }, 403);
          const item = { ...existing, id: 'collected', ref: 'PM-0100', title: String(body.title), status: 'inbox',
            body: `<!-- sovrel-chat-reference:${Buffer.from(JSON.stringify(body.source)).toString('base64url')} -->\n\n${body.snapshot}` };
          items = [...items, item];
          return json({ item, duplicate: false });
        }
        if (request.method() === 'PATCH') {
          const body = request.postDataJSON();
          assert.equal(body.status, 'ready');
          items = items.map(item => item.ref === 'PM-0100' ? { ...item, status: 'ready' } : item);
          return json({ item: items.at(-1) });
        }
        return json({});
      });
      await page.goto(url);
      await page.waitForTimeout(1000);
      assert.deepEqual(errors, [], await page.locator('body').innerText());
      await page.getByTestId('user-msg-collect').waitFor();
      // Exercise a real DOM range and the production message button.
      await page.locator('[data-transcript-item="user"] .user-content p').evaluate(element => {
        const node = element.firstChild!;
        const range = document.createRange();
        range.setStart(node, 18); range.setEnd(node, 40);
        const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range);
      });
      await page.getByTestId('user-msg-collect').click();
      assert.equal(await page.getByTestId('chat-collect-snapshot').inputValue(), 'selected task fragment');
      assert.equal(submitted.length, 0);
      const close = page.getByTestId('chat-collect').locator('header button');
      await close.click();
      assert.equal(submitted.length, 0);
      assert.equal(await page.getByTestId('user-msg-collect').evaluate(el => el === document.activeElement), true);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await page.locator('[data-turn-action="collect"]').click();
      assert.equal(await page.getByTestId('chat-collect-snapshot').inputValue(), 'First assistant message: investigate the regression.');
      const modal = page.getByTestId('chat-collect');
      for (const width of [360, 390, 1440]) {
        await page.setViewportSize({ width, height: width === 360 ? 800 : 844 });
        await page.screenshot({ path: path.join(artifactDir, `${locale}-${width}.png`), fullPage: true });
        assert.equal(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByTestId('chat-collect-title').fill('Draft in A');
      assert.match(await page.getByTestId('chat-collect-target').innerText(), /Research/);
      await modal.locator('select').nth(1).selectOption('append');
      await modal.locator('select').nth(2).selectOption('PM-0099');
      await modal.locator('select').nth(0).selectOption('project-b');
      assert.equal(await modal.locator('select').nth(1).inputValue(), 'inbox');
      await page.getByTestId('chat-collect-title').fill('Draft in B');
      await modal.locator('select').nth(0).selectOption('project-a');
      assert.equal(await page.getByTestId('chat-collect-title').inputValue(), 'Draft in A');
      await page.waitForFunction(() =>
        document.querySelectorAll<HTMLSelectElement>('[data-testid="chat-collect"] select')[2]?.value === 'PM-0099');
      assert.equal(await modal.locator('select').nth(2).inputValue(), 'PM-0099');
      await modal.locator('select').nth(1).selectOption('inbox');
      // Focus remains within the real modal, including reverse tab wrapping.
      await close.focus(); await page.keyboard.press('Shift+Tab');
      assert.equal(await page.getByTestId('chat-collect-submit').evaluate(el => el === document.activeElement), true);
      await page.keyboard.press('Tab');
      assert.equal(await close.evaluate(el => el === document.activeElement), true);
      fault = 'denied';
      await page.getByTestId('chat-collect-submit').click();
      await page.getByRole('alert').filter({ hasText: 'Permission denied' }).waitFor();
      assert.equal(await page.getByTestId('chat-collect-title').isEnabled(), true);
      assert.equal(await page.getByTestId('chat-collect-submit').isEnabled(), true);
      await page.getByTestId('chat-collect-title').fill('Corrected task');
      fault = 'none';
      await page.getByTestId('chat-collect-submit').evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
      await page.getByTestId('chat-collect-open-task').waitFor();
      await page.getByTestId('chat-collect-view-source').waitFor();
      assert.match(await modal.getByRole('status').innerText(), /PM-0100/);
      await modal.getByRole('button', { name: /Done|完成/ }).click();
      await modal.waitFor({ state: 'hidden' });
      assert.equal(submitted.length, 2);
      assert.equal(submitted[1]!.body.title, 'Corrected task');
      assert.deepEqual(submitted[1]!.body.source, { hostId: 'host-a', provider: 'codex', sessionId: 'session-a', turnId: 'turn', itemId: 'assistant' });
      await page.getByTestId('chat-inbox').locator('summary').click();
      const sourceButton = page.getByTestId('chat-inbox').getByRole('button').filter({ has: page.locator('svg.lucide-external-link') });
      await sourceButton.click();
      assert.equal(await page.getByTestId('opened-source').textContent(), 'host-a/codex/session-a/turn/assistant');
      assert.equal(await page.locator('[data-transcript-item="assistant"]').evaluate(el => el === document.activeElement), true);
      for (const mode of ['missing', 'mismatch']) {
        await page.getByTestId('source-mode').selectOption(mode);
        await sourceButton.click();
        assert.equal(await page.getByTestId('opened-source').textContent(), 'unavailable');
        assert.equal(await sourceButton.evaluate(el => el === document.activeElement), true);
      }
      await page.getByTestId('inbox-ready-PM-0100').click();
      await page.getByTestId('inbox-ready-PM-0100').waitFor({ state: 'hidden' });
      // Offline transmission is unknown and cannot be silently retried or reset on reload.
      await page.locator('[data-turn-action="collect"]').click();
      fault = 'offline';
      await page.getByTestId('chat-collect-submit').click();
      await modal.getByRole('alert').waitFor();
      assert.equal(await page.getByTestId('chat-collect-submit').isDisabled(), true);
      assert.equal(await page.getByTestId('chat-collect-snapshot').isDisabled(), true);
      await close.click();
      await page.reload();
      await page.getByTestId('chat-resume-draft').click();
      assert.equal(await page.getByTestId('chat-collect-submit').isDisabled(), true);
      assert.equal(submitted.length, 3);
      const stored = await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('sovrel:chat-intake:')));
      assert.equal(stored.length, 2);
      await context.close();
    }
    const navigation = await browser.newPage();
    await navigation.goto(`${url}?navigation`);
    await navigation.getByTestId('nav-window').click();
    await navigation.waitForFunction(() => document.activeElement?.getAttribute('data-transcript-item') === 'message-0');
    await navigation.reload();
    await navigation.getByTestId('nav-other-provider').click();
    assert.equal(await navigation.getByTestId('nav-active').textContent(), 'agy/other-session');
    await navigation.getByTestId('nav-window').click();
    await navigation.waitForFunction(() => document.activeElement?.getAttribute('data-transcript-item') === 'message-0');
    assert.equal(await navigation.getByTestId('nav-active').textContent(), 'codex/nav-session');
    await navigation.screenshot({ path: path.join(artifactDir, 'cross-provider-focus.png'), fullPage: true });
    await navigation.reload();
    await navigation.getByTestId('nav-server').click();
    await navigation.waitForFunction(() => document.activeElement?.getAttribute('data-transcript-item') === 'server-message');
    assert.equal(await navigation.getByTestId('nav-loads').textContent(), '1');
    await navigation.reload();
    await navigation.getByTestId('nav-server').click();
    await navigation.getByTestId('nav-switch').click();
    await navigation.waitForTimeout(600);
    assert.equal(await navigation.getByTestId('nav-switch').evaluate(el => el === document.activeElement), true);
    await navigation.waitForTimeout(8000);
    assert.equal(await navigation.getByTestId('nav-notice').textContent(), '');
    await navigation.close();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await server.close();
  }
});
