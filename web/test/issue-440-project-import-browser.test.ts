import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium, type Browser, type Page } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';
import type { Workspace } from '../src/lib/api';

const ARTIFACTS = path.resolve('artifacts/issue-440-workspace-state');

function workspace(id: string, cwd: string, verified = false): Workspace {
  return {
    id,
    projectId: null,
    hostId: 'win',
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: verified
      ? {
          id: `mapping-${id}`,
          hostId: 'win',
          workspaceId: id,
          localRoot: cwd,
          hostRoot: cwd,
          state: 'verified',
          platform: 'win32',
          caseSensitivity: 'insensitive',
          homePath: null,
          verifiedAt: 1,
          errorCode: null,
          error: null,
        }
      : null,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 10_000);
    }),
  ]);
}

async function launchBrowser(t: {
  skip: (message?: string) => void;
}): Promise<Browser | null> {
  try {
    return await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : {
            channel:
              process.env.PLAYWRIGHT_CHANNEL ||
              (process.platform === 'win32' ? 'msedge' : 'chrome'),
          }),
    });
  } catch (error) {
    t.skip(`Chromium/Edge is unavailable: ${String(error)}`);
    return null;
  }
}

test(
  'Issue #440 Project Import prefers a newer published generation during pending scans and preview refresh',
  { timeout: 120_000 },
  async (t) => {
    const browser = await launchBrowser(t);
    if (!browser) return;
    const vite = await createServer({
      configFile: path.resolve('web/vite.config.ts'),
      server: { middlewareMode: true, hmr: false, open: false },
      logLevel: 'error',
    });
    const listener = await listenOnEphemeralPort(() =>
      http.createServer(vite.middlewares),
    );
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    const passiveGate = [deferred(), deferred()];
    const projectGate = [deferred(), deferred()];
    const sessionGate = [deferred(), deferred()];
    const passiveStarted = [deferred(), deferred()];
    const passiveAnswered = [deferred(), deferred()];
    const projectsStarted = [deferred(), deferred()];
    const sessionsStarted = [deferred(), deferred()];
    try {
      const fresh = workspace('ws-fresh', 'C:\\Projects\\FreshRepo', false);
      const verifiedFresh = workspace('ws-fresh', 'C:\\Projects\\FreshRepo', true);
      const other = workspace('ws-other', 'C:\\Projects\\OtherRepo', false);
      const refreshed = workspace(
        'ws-refreshed',
        'C:\\Projects\\RefreshedRepo',
        false,
      );
      let workspaceRequestMode:
        | 'passive-0'
        | 'verify-refresh-fail'
        | 'passive-1'
        | 'refresh-1' = 'passive-0';
      let projectGets = 0;
      let sessionGets = 0;
      const page: Page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(10_000);
      const browserErrors: string[] = [];
      page.on('pageerror', (error) => browserErrors.push(`pageerror: ${error.message}`));
      page.on('console', (message) => {
        if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`);
      });
      await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (
          pathname === '/api/workspaces' &&
          route.request().method() === 'GET'
        ) {
          if (workspaceRequestMode === 'verify-refresh-fail') {
            await route.fulfill({
              status: 503,
              json: { error: 'refresh unavailable', code: 'upstream_failed' },
            });
          } else if (workspaceRequestMode === 'passive-0') {
            const batch = 0;
            passiveStarted[batch]!.resolve();
            await passiveGate[batch]!.promise;
            await route.fulfill({ json: { workspaces: [fresh, other] } });
            passiveAnswered[batch]!.resolve();
          } else if (workspaceRequestMode === 'passive-1') {
            const batch = 1;
            passiveStarted[batch]!.resolve();
            await passiveGate[batch]!.promise;
            await route.fulfill({ json: { workspaces: [] } });
            passiveAnswered[batch]!.resolve();
          } else {
            await route.fulfill({
              json: { workspaces: [refreshed] },
            });
          }
          return;
        }
        if (
          pathname === '/api/workspaces/ws-fresh/verify' &&
          route.request().method() === 'POST'
        ) {
          await route.fulfill({
            json: {
              workspace: verifiedFresh,
              verification: verifiedFresh.verification,
            },
          });
          return;
        }
        if (
          pathname === '/api/hosts/win/projects' &&
          route.request().method() === 'GET'
        ) {
          projectGets += 1;
          const batch = projectGets - 1;
          projectsStarted[batch]!.resolve();
          await projectGate[batch]!.promise;
          await route.fulfill({ json: { projects: [] } });
          return;
        }
        if (
          pathname === '/api/sessions' &&
          route.request().method() === 'GET'
        ) {
          sessionGets += 1;
          const batch = sessionGets - 1;
          sessionsStarted[batch]!.resolve();
          await sessionGate[batch]!.promise;
          await route.fulfill({ json: { sessions: [] } });
          return;
        }
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await page.addInitScript(() =>
        localStorage.setItem('codex.prefs.locale', 'zh-CN'),
      );
      await page.goto(`${listener.url}/test/fixtures/project-import-state.html`);
      await Promise.all([
        withTimeout(passiveStarted[0]!.promise, 'initial passive Workspace read'),
        withTimeout(projectsStarted[0]!.promise, 'initial project scan'),
      ]);
      projectGate[0]!.resolve();
      await withTimeout(sessionsStarted[0]!.promise, 'initial session scan');
      passiveGate[0]!.resolve();
      await withTimeout(passiveAnswered[0]!.promise, 'initial passive Workspace answer');
      workspaceRequestMode = 'verify-refresh-fail';
      await page.evaluate(() =>
        window.__projectImportFixture?.verify('ws-fresh'),
      );
      sessionGate[0]!.resolve();
      await page
        .locator('.project-import-path')
        .filter({ hasText: 'C:\\Projects\\FreshRepo' })
        .waitFor()
        .catch(async (error) => {
          throw new Error(
            `${String(error)}\nerrors=${browserErrors.join(' | ')}\nbody=${await page.locator('body').innerText()}`,
          );
        });
      assert.equal(await page.locator('.project-import-row').count(), 2);
      const verifiedRow = page.locator(
        '.project-import-row[data-workspace-verification-state="verified"]',
      );
      await verifiedRow.waitFor();
      assert.match(await verifiedRow.innerText(), /C:\\Projects\\FreshRepo/);
      assert.match(
        await verifiedRow.locator('[data-import-workspace-verified]').innerText(),
        /已验证/,
      );
      assert.equal(
        await page
          .locator('.project-import-row')
          .filter({ hasText: 'C:\\Projects\\OtherRepo' })
          .count(),
        1,
      );
      await page.screenshot({
        path: path.join(ARTIFACTS, 'project-import-partial-overlay.png'),
        fullPage: true,
      });

      workspaceRequestMode = 'passive-1';
      await page.locator('[data-testid="project-import-refresh"]').click();
      await Promise.all([
        withTimeout(passiveStarted[1]!.promise, 'refreshed passive Workspace read'),
        withTimeout(projectsStarted[1]!.promise, 'refreshed project scan'),
      ]);
      projectGate[1]!.resolve();
      await withTimeout(sessionsStarted[1]!.promise, 'refreshed session scan');
      workspaceRequestMode = 'refresh-1';
      await page.evaluate(() => window.__projectImportFixture?.refresh());
      passiveGate[1]!.resolve();
      sessionGate[1]!.resolve();
      await page
        .locator('.project-import-path')
        .filter({ hasText: 'C:\\Projects\\RefreshedRepo' })
        .waitFor();
      assert.equal(await page.locator('.project-import-row').count(), 1);
      assert.equal(
        await page
          .locator('.project-import-path')
          .filter({ hasText: 'C:\\Projects\\FreshRepo' })
          .count(),
        0,
      );
      await page.screenshot({
        path: path.join(ARTIFACTS, 'project-import-superseded-refresh.png'),
        fullPage: true,
      });
      await page.context().close();
    } finally {
      for (const gate of [...passiveGate, ...projectGate, ...sessionGate]) gate.resolve();
      await browser.close();
      await vite.close();
      listener.server.closeAllConnections();
      await new Promise<void>((resolve) => listener.server.close(() => resolve()));
    }
  },
);
