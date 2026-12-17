import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const codexRequest = {
  schemaVersion: 1,
  requestId: 'request-1',
  hostId: 'host-a',
  sessionId: 'thread-a',
  providerId: 'codex',
  sourceMethod: 'item/tool/requestUserInput',
  kind: 'form',
  title: 'Choose scope',
  summary: 'Which scope should be used?',
  fields: [
    {
      id: 'scope',
      kind: 'select',
      label: 'Choose scope',
      description: 'Which scope should be used?',
      required: true,
      options: [
        { id: 'option-1', label: 'Workspace', description: 'Only this workspace' },
        { id: 'option-2', label: 'Host', description: 'The whole Host' },
      ],
      text: null,
      allowOther: false,
      defaultValue: null,
    },
    {
      id: 'note',
      kind: 'text',
      label: 'Note',
      description: 'Anything else?',
      required: true,
      options: null,
      text: {
        multiline: true,
        minLength: 0,
        maxLength: 8000,
        placeholder: null,
        secret: false,
        valueType: 'string',
        minimum: null,
        maximum: null,
      },
      allowOther: false,
      defaultValue: null,
    },
  ],
  required: true,
  createdAt: 1,
  expiresAt: null,
  supported: true,
  unsupportedReason: null,
};

const unsupportedRequest = {
  ...codexRequest,
  requestId: 'request-2',
  sourceMethod: 'mcpServer/elicitation/request',
  title: 'OAuth',
  summary: 'Open the provider page',
  fields: [],
  supported: false,
  unsupportedReason: 'External URLs are not opened from user-input requests.',
};

test('user-input panel submits selected options and cancels unsupported MCP URL requests', { timeout: 90_000 }, async (t) => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.platform === 'win32' ? { channel: 'msedge' } : {}),
    });
  } catch (error) {
    t.skip(`Browser unavailable: ${String(error)}`);
    return;
  }
  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 23252, open: false },
    logLevel: 'error',
  });
  try {
    await server.listen();
    const address = server.httpServer!.address();
    assert.ok(address && typeof address === 'object');
    for (const locale of ['en-US', 'zh-CN']) {
      const submits: unknown[] = [];
      let current: typeof codexRequest | typeof unsupportedRequest = codexRequest;
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text());
      });
      page.on('requestfailed', (request) => {
        errors.push(`${request.method()} ${request.url()} ${request.failure()?.errorText ?? ''}`);
      });
      await page.addInitScript(
        (value) => localStorage.setItem('codex.prefs.locale', value),
        locale,
      );
      await page.route('**/api/**', async (route) => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (!pathname.includes('/sessions/thread-a/user-input')) {
          return route.fulfill({ contentType: 'application/json', body: '{}' });
        }
        if (request.method() === 'POST') {
          submits.push(request.postDataJSON());
          current = { ...codexRequest, requestId: 'submitted' };
          return route.fulfill({
            contentType: 'application/json',
            body: JSON.stringify({ ok: true }),
          });
        }
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            schemaVersion: 1,
            requests: current.requestId === 'submitted' ? [] : [current],
            connected: true,
            hostStatus: 'online',
          }),
        });
      });
      await page.goto(`http://127.0.0.1:${address.port}/test/fixtures/user-input.html`);
      await page.locator('.user-input-request').waitFor().catch(async (cause) => {
        throw new Error(
          `${String(cause)}\nerrors=${errors.join(' | ')}\nbody=${await page.locator('body').innerText()}`,
        );
      });
      assert.deepEqual(errors, []);
      await page.locator('.user-input-option').filter({ hasText: 'Host' }).click();
      assert.equal(await page.locator('.user-input-option[aria-pressed="true"] .user-input-option__mark').count(), 1);
      await page.locator('textarea[aria-label="Note"]').fill('Deploy from the Host');
      for (const width of [1440, 820, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
          false,
        );
      }
      await page.getByRole('button', { name: /Submit answer|提交回答/ }).click();
      await page.locator('.user-input-request').waitFor({ state: 'detached' });
      assert.equal(submits.length, 1);
      assert.deepEqual(
        (submits[0] as { decision: string; answers: unknown }).decision,
        'submit',
      );
      assert.deepEqual(
        (submits[0] as { answers: Record<string, unknown> }).answers,
        {
          scope: { selectedIds: ['option-2'] },
          note: { text: 'Deploy from the Host' },
        },
      );

      current = unsupportedRequest;
      await page.reload();
      await page.locator('.user-input-request').waitFor();
      await page.getByRole('button', { name: /Cancel request|取消请求/ }).click();
      await page.locator('.user-input-request').waitFor({ state: 'detached' });
      assert.equal(submits.length, 2);
      assert.equal(
        (submits[1] as { decision: string }).decision,
        'cancel',
      );
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
        false,
      );
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }
});
