import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { loadCss } from './cssStyles';

test('HostDialog keeps confirm-bar and delete error fixed above dialog-foot and handles confirm/cancel/Esc', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome'),
      headless: true,
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for HostDialog delete-bar interaction test');
    return;
  }

  const entrySource = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { setLocale } from './web/src/i18n/store';
    import { configureHubClient, createHubClient } from './web/src/lib/api';
    import { HostDialog } from './web/src/views/HostDialog';

    setLocale('zh-CN');
    let seq = 0;
    const cryptoObj = globalThis.crypto || {};
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        ...cryptoObj,
        randomUUID: () => '00000000-0000-4000-8000-' + String(++seq).padStart(12, '0'),
      },
    });
    const state = {
      deleteCalls: [],
      deletedIds: [],
      closeCalls: 0,
      deleteStatus: 500,
    };
    window.__hostDialogTest = state;

    configureHubClient(createHubClient({
      fetcher: async (input, init = {}) => {
        const url = typeof input === 'string' ? input : input.url;
        const method = (init.method || 'GET').toUpperCase();
        if (url.includes('/api/auth/csrf')) {
          return new Response(JSON.stringify({ token: 'csrf-test' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'GET' && url.includes('/config/inventory')) {
          return new Response(JSON.stringify({ error: 'not found' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (method === 'DELETE' && url.includes('/api/hosts/')) {
          state.deleteCalls.push({ url, method });
          if (state.deleteStatus >= 400) {
            return new Response(JSON.stringify({ error: 'Delete host failed on server' }), {
              status: state.deleteStatus,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ error: 'unhandled mock route: ' + method + ' ' + url }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      },
    }));

    const host = {
      id: 'h-1',
      name: 'tencent-prod',
      kind: 'ssh',
      sshTarget: 'ubuntu@203.0.113.10',
      sshPort: 22,
      enabled: true,
      status: 'online',
      lastSeenAt: Date.now(),
      error: null,
      serverVersion: '0.1.75',
      providers: ['codex', 'agy', 'claude-code'],
    };

    createRoot(document.getElementById('root')).render(
      React.createElement(HostDialog, {
        host,
        onClose: () => { state.closeCalls += 1; },
        onSaved: () => {},
        onDeleted: (id) => { state.deletedIds.push(id); },
      }),
    );
  `;

  try {
    const bundle = await build({
      stdin: {
        contents: entrySource,
        resolveDir: process.cwd(),
        loader: 'tsx',
        sourcefile: 'issue-586-host-dialog-fixture.tsx',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"' },
    });
    const css = [loadCss('theme.css'), loadCss('components.css')].join('\n');
    const js = bundle.outputFiles[0]!.text;

    for (const viewport of [
      { width: 900, height: 520, name: 'desktop-short' },
      { width: 390, height: 640, name: 'mobile-narrow' },
    ]) {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } });
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(msg.text());
      });
      await page.setContent(`<!doctype html><html><head><style>${css}</style></head><body><div id="root"></div></body></html>`);
      await page.addScriptTag({ content: js });

      const body = page.locator('.dialog-body');
      const deleteBtn = page.getByTestId('host-dialog-delete-btn');
      const confirmBar = page.getByTestId('host-dialog-confirm-bar');
      const footBar = page.getByTestId('host-dialog-foot-bar');
      const footer = page.locator('.dialog-foot');

      await deleteBtn.waitFor({ state: 'visible', timeout: 5_000 }).catch((cause) => {
        throw new Error(`${viewport.name}: deleteBtn not visible: ${cause}\nerrors=${pageErrors.join(' | ')}`);
      });
      const metrics = await body
        .evaluate((el) => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        }), undefined, { timeout: 5_000 })
        .catch((cause) => {
          throw new Error(`${viewport.name}: body.evaluate failed: ${cause}\nerrors=${pageErrors.join(' | ')}`);
        });
      assert.equal(metrics.scrollTop, 0, `${viewport.name}: dialog-body starts scrolled at top`);
      assert.ok(metrics.scrollHeight > metrics.clientHeight, `${viewport.name}: dialog-body should overflow vertically`);

      // Click delete trigger -> confirm bar appears outside .dialog-body and inside viewport above .dialog-foot.
      await deleteBtn.click();
      await confirmBar.waitFor({ state: 'visible' });
      const domPlacement = await page.evaluate(() => {
        const bodyEl = document.querySelector('.dialog-body')!;
        const footBarEl = document.querySelector('[data-testid="host-dialog-foot-bar"]')!;
        const confirmEl = document.querySelector('[data-testid="host-dialog-confirm-bar"]')!;
        const footEl = document.querySelector('.dialog-foot')!;
        return {
          confirmInBody: bodyEl.contains(confirmEl),
          confirmInFootBar: footBarEl.contains(confirmEl),
          footBarBeforeFoot: footBarEl.nextElementSibling === footEl,
          focusedTag: document.activeElement?.tagName,
          focusedText: document.activeElement?.textContent?.trim(),
          overflowX: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(domPlacement.confirmInBody, false, `${viewport.name}: confirm-bar must sit outside .dialog-body`);
      assert.equal(domPlacement.confirmInFootBar, true, `${viewport.name}: confirm-bar must sit inside .dialog-foot-bar`);
      assert.equal(domPlacement.footBarBeforeFoot, true, `${viewport.name}: .dialog-foot-bar must sit directly above .dialog-foot`);
      assert.equal(domPlacement.focusedTag, 'BUTTON', `${viewport.name}: opening confirm-bar moves focus to cancel button`);
      assert.equal(domPlacement.focusedText, '取消');
      assert.equal(domPlacement.overflowX, false, `${viewport.name}: no horizontal overflow`);

      const barBox = await confirmBar.boundingBox();
      const footBox = await footer.boundingBox();
      assert.ok(barBox && footBox, `${viewport.name}: confirm-bar and footer have layout boxes`);
      assert.ok(barBox.y >= 0 && barBox.y + barBox.height <= viewport.height, `${viewport.name}: confirm-bar visible in viewport`);
      assert.ok(barBox.y + barBox.height <= footBox.y + 1, `${viewport.name}: confirm-bar sits above .dialog-foot`);

      // Clicking delete trigger again dismisses confirm bar cleanly.
      await deleteBtn.click();
      await confirmBar.waitFor({ state: 'hidden' });

      // Escape dismisses confirm bar before closing dialog, restoring focus to delete trigger.
      await deleteBtn.click();
      await confirmBar.waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await confirmBar.waitFor({ state: 'hidden' });
      const afterEsc = await page.evaluate(() => ({
        closeCalls: (window as unknown as { __hostDialogTest: { closeCalls: number } }).__hostDialogTest.closeCalls,
        activeTestId: document.activeElement?.getAttribute('data-testid'),
      }));
      assert.equal(afterEsc.closeCalls, 0, `${viewport.name}: Escape cancels confirm bar without closing dialog`);
      await page.waitForTimeout(20);
      const focusedAfterEsc = await page.evaluate(() => document.activeElement?.getAttribute('data-testid'));
      assert.equal(focusedAfterEsc, 'host-dialog-delete-btn', `${viewport.name}: Escape restores focus to delete trigger`);

      // Failed delete displays FieldError inside .dialog-foot-bar outside .dialog-body and visible in viewport.
      await deleteBtn.click();
      await confirmBar.waitFor({ state: 'visible' });
      await page.getByTestId('host-dialog-confirm-delete-btn').click();
      const errorEl = footBar.locator('.field-error');
      await errorEl.waitFor({ state: 'visible' });
      assert.equal(await errorEl.textContent(), 'Delete host failed on server');
      const errPlacement = await page.evaluate(() => {
        const bodyEl = document.querySelector('.dialog-body')!;
        const errNode = document.querySelector('[data-testid="host-dialog-foot-bar"] .field-error')!;
        return { errInBody: bodyEl.contains(errNode) };
      });
      assert.equal(errPlacement.errInBody, false, `${viewport.name}: delete error must sit outside .dialog-body`);
      const errBox = await errorEl.boundingBox();
      assert.ok(errBox && errBox.y >= 0 && errBox.y + errBox.height <= viewport.height, `${viewport.name}: delete error visible in viewport`);

      // Successful delete calls DELETE /api/hosts/h-1, onDeleted('h-1'), and onClose().
      await page.evaluate(() => {
        (window as unknown as { __hostDialogTest: { deleteStatus: number } }).__hostDialogTest.deleteStatus = 200;
      });
      await page.getByTestId('host-dialog-confirm-delete-btn').click();
      await page.waitForFunction(() => (window as unknown as { __hostDialogTest: { closeCalls: number } }).__hostDialogTest.closeCalls === 1);
      const result = await page.evaluate(() => (window as unknown as {
        __hostDialogTest: { deleteCalls: Array<{ url: string; method: string }>; deletedIds: string[]; closeCalls: number };
      }).__hostDialogTest);
      assert.equal(result.deleteCalls.length, 2, `${viewport.name}: both failed and succeeded delete requests executed`);
      assert.match(result.deleteCalls[1]!.url, /\/api\/hosts\/h-1$/);
      assert.equal(result.deleteCalls[1]!.method, 'DELETE');
      assert.deepEqual(result.deletedIds, ['h-1']);
      assert.equal(result.closeCalls, 1);

      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('08-dialogs.css avoids literal colors and hash issue refs in comments', () => {
  const css = fs.readFileSync(path.resolve('web/src/styles/components/08-dialogs.css'), 'utf8');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
