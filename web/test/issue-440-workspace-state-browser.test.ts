import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';
import type { PathMapping, Workspace } from '../src/lib/api';

const ARTIFACTS = path.resolve('artifacts/issue-440-workspace-state');

function workspace(
  id: string,
  hostId: string,
  cwd: string,
  state: PathMapping['state'] | null,
): Workspace {
  const mapping: PathMapping | null = state
    ? {
        id: `mapping-${id}`,
        hostId,
        workspaceId: id,
        localRoot: null,
        hostRoot: state === 'verified' ? cwd : null,
        state,
        platform: hostId === 'win' ? 'win32' : 'posix',
        caseSensitivity: hostId === 'win' ? 'insensitive' : 'sensitive',
        homePath: null,
        verifiedAt: state === 'verified' ? 1 : null,
        errorCode: state === 'failed' ? 'path_unverified' : null,
        error:
          state === 'failed'
            ? 'workspace root has not been verified on this Host'
            : null,
      }
    : null;
  return {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: mapping,
    verificationContext:
      state === 'verified'
        ? {
            state: 'verified',
            reasonCode: null,
            verifiedHostId: null,
            verifiedHostName: null,
            conflictingWorkspaceId: null,
          }
        : state === 'failed'
          ? {
              state: 'missing_path',
              reasonCode: 'path_unverified',
              verifiedHostId: null,
              verifiedHostName: null,
              conflictingWorkspaceId: null,
            }
          : null,
  };
}

function mapping(workspace: Workspace, state: PathMapping['state']): PathMapping {
  return {
    id: `mapping-${workspace.id}`,
    hostId: workspace.hostId,
    workspaceId: workspace.id,
    localRoot: null,
    hostRoot: state === 'verified' ? workspace.cwd : null,
    state,
    platform: 'win32',
    caseSensitivity: 'insensitive',
    homePath: null,
    verifiedAt: state === 'verified' ? 1 : null,
    errorCode: state === 'failed' ? 'path_unverified' : null,
    error:
      state === 'failed'
        ? 'workspace root has not been verified on this Host'
        : null,
  };
}

function previewPayload(workspace: Workspace) {
  const state = workspace.verification?.state ?? 'unverified';
  return {
    revision: 'workspace-readonly-preview-v1',
    readOnly: true,
    pathAuthority: 'preview_only',
    writeAuthority: 'none',
    automaticWrite: false,
    workspaceId: workspace.id,
    hostId: workspace.hostId,
    cwd: workspace.cwd,
    verification: {
      state,
      errorCode: workspace.verification?.errorCode ?? null,
      error: workspace.verification?.error ?? null,
      context:
        workspace.verificationContext ?? {
          state: 'unverified',
          reasonCode: null,
          verifiedHostId: null,
          verifiedHostName: null,
          conflictingWorkspaceId: null,
        },
    },
    summary: {
      entryCount: 1,
      directoryCount: 0,
      fileCount: 1,
      symlinkCount: 0,
      totalFileBytes: 12,
      truncated: false,
    },
    entries: [{ name: 'README.md', kind: 'file', size: 12, mtimeMs: 1 }],
    sampledAt: Date.now(),
    boundaries: {
      topLevelOnly: true,
      fileContents: false,
      recursiveTraversal: false,
      arbitraryPathInput: false,
      sessionAuthority: false,
      terminalAuthority: false,
      writeAuthority: false,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function fulfillCommon(
  route: Route,
  pathname: string,
  current: () => Workspace[],
): Promise<boolean> {
  if (pathname === '/api/workspaces' && route.request().method() === 'GET') {
    await route.fulfill({ json: { workspaces: current() } });
    return true;
  }
  const preview = pathname.match(/^\/api\/workspaces\/([^/]+)\/preview$/);
  if (preview && route.request().method() === 'GET') {
    const target =
      current().find((entry) => entry.id === decodeURIComponent(preview[1]!)) ??
      current()[0]!;
    await route.fulfill({ json: { preview: previewPayload(target) } });
    return true;
  }
  if (pathname === '/api/providers' && route.request().method() === 'GET') {
    await route.fulfill({ json: { providers: [] } });
    return true;
  }
  if (pathname === '/api/agents' && route.request().method() === 'GET') {
    await route.fulfill({ json: { agents: [] } });
    return true;
  }
  if (
    pathname === '/api/hosts/recommendation' &&
    route.request().method() === 'GET'
  ) {
    await route.fulfill({ json: { recommendations: [] } });
    return true;
  }
  if (
    /^\/api\/hosts\/[^/]+\/models$/.test(pathname) &&
    route.request().method() === 'GET'
  ) {
    await route.fulfill({ json: { models: [], warning: null } });
    return true;
  }
  const probe = pathname.match(
    /^\/api\/hosts\/([^/]+)\/providers\/(codex|agy|claude-code)\/probe$/,
  );
  if (probe && route.request().method() === 'POST') {
    const now = Date.now();
    await route.fulfill({
      json: {
        provider: decodeURIComponent(probe[2]!),
        availability: 'available',
        version: 'fixture-1',
        loginStatus: 'authenticated',
        errorKind: null,
        probedAt: now,
        expiresAt: now + 60_000,
        error: null,
      },
    });
    return true;
  }
  if (
    pathname === '/api/sessions/forks/preview' &&
    route.request().method() === 'GET'
  ) {
    const url = new URL(route.request().url());
    await route.fulfill({
      json: {
        preview: {
          kind: 'native',
          sourceConversationId: 'conversation-fixture',
          sourceProviderId: url.searchParams.get('sourceProviderId') ?? 'codex',
          sourceHostId: url.searchParams.get('sourceHostId') ?? 'win',
          sourceNativeId: url.searchParams.get('sourceNativeId') ?? 'native-fixture',
          sourceTitle: 'Fixture session',
          targetProviderId: url.searchParams.get('targetProviderId') ?? 'codex',
          targetHostId: url.searchParams.get('targetHostId') ?? 'win',
          targetWorkspaceId: url.searchParams.get('targetWorkspaceId'),
          targetWorkspaceRoot: null,
          content: null,
          contextHash: null,
          includedMessages: 0,
          omittedItems: 0,
          omittedMessages: 0,
        },
      },
    });
    return true;
  }
  return false;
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

async function expectConverged(page: Page, state: 'verified' | 'missing_path') {
  const coreSelectors = [
    '[data-fixture="rail"]',
    '[data-fixture="preview"]',
    '[data-fixture="settings"]',
  ];
  for (const selector of coreSelectors) {
    await page
      .locator(`${selector}[data-workspace-verification-state="${state}"]`)
      .waitFor();
  }
  if (state === 'verified') {
    for (const selector of [
      '[data-fixture="new-session"] #new-session-workspace option[value="ws-win"][data-workspace-verification-state="verified"]',
      '[data-fixture="draft"] [data-workspace-verification-state="verified"]',
      '[data-fixture="delegation"] #delegation-target-workspace option[value="ws-win"][data-workspace-verification-state="verified"]',
      '[data-fixture="preset"] [data-preset-workspace="step-1"] option[value="ws-win"][data-workspace-verification-state="verified"]',
      '[data-fixture="fork"] #fork-workspace option[value="ws-win"][data-workspace-verification-state="verified"]',
      '[data-fixture="delegation-review"] [data-workspace-verification-state="verified"]',
    ]) {
      await page.locator(selector).waitFor({ state: 'attached' });
    }
  } else {
    for (const selector of [
      '[data-fixture="new-session"] #new-session-workspace option[value="ws-win"][data-workspace-verification-state="missing_path"]',
      '[data-fixture="draft"] [data-workspace-verification-state="missing_path"]',
      '[data-fixture="fork"] #fork-workspace option[value="ws-win"][data-workspace-verification-state="missing_path"]',
      '[data-fixture="delegation-review"] [data-workspace-verification-state="missing_path"]',
      '[data-fixture="delegation"] [data-delegation-unverified-workspaces] [data-workspace-verify="ws-win"]',
    ]) {
      await page.locator(selector).waitFor({ state: 'attached' });
    }
  }
}

test(
  'Issue #440 stale responses cannot overwrite newer Workspace state in real UI consumers',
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
    const releaseVerify = deferred<void>();
    try {
      const unverified = workspace('ws-win', 'win', 'C:\\Projects\\Repo', null);
      const remote = workspace('ws-zgca', 'zgca', 'C:\\Projects\\Repo', 'verified');
      const verified = workspace('ws-win', 'win', 'C:\\Projects\\Repo', 'verified');
      const initial = [unverified, remote];
      const fresh = [verified, remote];
      const stale = [unverified, remote];
      let currentServer = initial;
      let nextList: Workspace[] | null = null;
      const verifyStarted = deferred<void>();
      const verifyAnswered = deferred<void>();
      let verifyCalls = 0;

      const page = await browser.newPage({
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
          const response = nextList ?? currentServer;
          nextList = null;
          currentServer = response;
          await route.fulfill({ json: { workspaces: response } });
          return;
        }
        if (
          pathname === '/api/workspaces/ws-win/verify' &&
          route.request().method() === 'POST'
        ) {
          verifyCalls += 1;
          if (verifyCalls === 1) {
            verifyStarted.resolve();
            await releaseVerify.promise;
            currentServer = stale;
            await route.fulfill({
              json: {
                workspace: stale[0],
                verification: mapping(stale[0]!, 'verified'),
              },
            });
            verifyAnswered.resolve();
            return;
          }
          currentServer = fresh;
          await route.fulfill({
            json: { workspace: verified, verification: mapping(verified, 'verified') },
          });
          return;
        }
        if (await fulfillCommon(route, pathname, () => currentServer)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await page.addInitScript(() => {
        localStorage.setItem('codex.prefs.locale', 'zh-CN');
      });
      await page.goto(`${listener.url}/test/fixtures/workspace-state.html`);
      await page
        .locator('[data-fixture="preview"] .workspace-directory-preview__entries')
        .waitFor()
        .catch(async (cause) => {
          throw new Error(
            `${String(cause)}\nerrors=${browserErrors.join(' | ')}\nbody=${await page.locator('body').innerText()}`,
          );
        });
      assert.equal(
        await page
          .locator('[data-fixture="rail"] [data-workspace-host="win"]')
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator('[data-fixture="rail"] [data-workspace-host="zgca"]')
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator('[data-fixture="rail"] [data-workspace-host-badge]')
          .count(),
        0,
      );

      await page
        .locator('[data-fixture="settings"] [data-settings-workspace-verify="ws-win"]')
        .click();
      await verifyStarted.promise;
      nextList = fresh;
      await page
        .locator('[data-fixture="preview"] [data-workspace-preview-refresh="ws-win"]')
        .click();
      await page
        .locator(
          '[data-fixture="new-session"] #new-session-workspace option[value="ws-win"][data-workspace-verification-state="verified"]',
        )
        .waitFor({ state: 'attached' })
        .catch(async (error) => {
          const states = await page
            .locator('[data-fixture], [data-fixture-consumer]')
            .evaluateAll((nodes) =>
              nodes.map((node) => ({
                fixture: node.getAttribute('data-fixture'),
                consumer: node.getAttribute('data-fixture-consumer'),
                state: node.getAttribute('data-workspace-verification-state'),
                generation: node.getAttribute('data-state-generation'),
              })),
            );
          console.error('Workspace convergence debug:', {
            states,
            currentServer: currentServer.map((entry) => ({
              id: entry.id,
              state: entry.verification?.state,
            })),
          });
          throw error;
        });
      const generationBeforeLateResponse = Number(
        await page
          .locator('[data-fixture-root]')
          .getAttribute('data-state-generation'),
      );
      releaseVerify.resolve();
      await verifyAnswered.promise;
      await page.waitForTimeout(250);
      await expectConverged(page, 'verified');
      assert.equal(
        await page
          .locator('[data-fixture-root]')
          .getAttribute('data-state-generation'),
        String(generationBeforeLateResponse),
      );
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-authority="verified"]')
          .count(),
        1,
      );
      await page.screenshot({
        path: path.join(ARTIFACTS, 'stale-response-suppressed.png'),
        fullPage: true,
      });

      currentServer = fresh;
      nextList = null;
      await page.reload();
      await page
        .locator('[data-fixture="preview"] .workspace-directory-preview__entries')
        .waitFor();
      await expectConverged(page, 'verified');
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-verify="ws-win"]')
          .count(),
        0,
      );
      await page.context().close();
    } catch (error) {
      console.error('Issue #440 stale-response browser failure:', error);
      throw error;
    } finally {
      releaseVerify.resolve();
      await browser.close();
      await vite.close();
      listener.server.closeAllConnections();
      await new Promise<void>((resolve) => listener.server.close(() => resolve()));
    }
  },
);

test(
  'Issue #440 failed verification stays localized/read-only and hidden warnings persist without unlocking',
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
    try {
      const unverified = workspace('ws-win', 'win', 'C:\\Projects\\Repo', null);
      const remote = workspace('ws-zgca', 'zgca', 'C:\\Projects\\Repo', 'verified');
      const failed = workspace('ws-win', 'win', 'C:\\Projects\\Repo', 'failed');
      let currentServer = [unverified, remote];
      const page = await browser.newPage({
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
          pathname === '/api/workspaces/ws-win/verify' &&
          route.request().method() === 'POST'
        ) {
          currentServer = [failed, remote];
          await route.fulfill({
            status: 409,
            json: {
              error: 'workspace root has not been verified on this Host',
              code: 'path_unverified',
            },
          });
          return;
        }
        if (await fulfillCommon(route, pathname, () => currentServer)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await page.addInitScript(() => {
        localStorage.setItem('codex.prefs.locale', 'zh-CN');
      });
      await page.goto(`${listener.url}/test/fixtures/workspace-state.html`);
      await page
        .locator('[data-fixture="preview"] .workspace-directory-preview__entries')
        .waitFor()
        .catch(async (cause) => {
          throw new Error(
            `${String(cause)}\nerrors=${browserErrors.join(' | ')}\nbody=${await page.locator('body').innerText()}`,
          );
        });
      const ignore = page.locator(
        '[data-fixture="preview"] button[aria-pressed="false"]',
      );
      await ignore.click();
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-preview="ws-win"]')
          .getAttribute('data-workspace-warning-ignored'),
        'true',
      );
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-preview="ws-win"]')
          .getAttribute('data-workspace-authority'),
        'readonly',
      );

      await page
        .locator('[data-fixture="preview"] [data-workspace-verify="ws-win"]')
        .click();
      await page.locator('[data-fixture="preview"] [role="alert"]').waitFor();
      await expectConverged(page, 'missing_path');
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-preview="ws-win"]')
          .getAttribute('data-workspace-authority'),
        'readonly',
      );
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /workspace root has not been verified/,
      );
      assert.match(await page.locator('body').innerText(), /尚未验证/);
      await page.screenshot({
        path: path.join(ARTIFACTS, 'failed-readonly-ignored-warning.png'),
        fullPage: true,
      });

      await page.reload();
      await page
        .locator('[data-fixture="preview"] .workspace-directory-preview__entries')
        .waitFor();
      await expectConverged(page, 'missing_path');
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-preview="ws-win"]')
          .getAttribute('data-workspace-warning-ignored'),
        'true',
      );
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-preview="ws-win"]')
          .getAttribute('data-workspace-authority'),
        'readonly',
      );
      assert.equal(
        await page
          .locator('[data-fixture="preview"] button[aria-pressed="true"]')
          .count(),
        1,
      );
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /workspace root has not been verified/,
      );
      await page.context().close();
    } catch (error) {
      console.error('Issue #440 failure-state browser failure:', error);
      throw error;
    } finally {
      await browser.close();
      await vite.close();
      listener.server.closeAllConnections();
      await new Promise<void>((resolve) => listener.server.close(() => resolve()));
    }
  },
);

test(
  'Issue #440 verification started from the Rail converges every Workspace consumer',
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
    try {
      const unverified = workspace('ws-win', 'win', 'C:\\Projects\\Repo', null);
      const remote = workspace('ws-zgca', 'zgca', 'C:\\Projects\\Repo', 'verified');
      const verified = workspace('ws-win', 'win', 'C:\\Projects\\Repo', 'verified');
      let currentServer = [unverified, remote];
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(10_000);
      await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (
          pathname === '/api/workspaces/ws-win/verify' &&
          route.request().method() === 'POST'
        ) {
          currentServer = [verified, remote];
          await route.fulfill({
            json: { workspace: verified, verification: mapping(verified, 'verified') },
          });
          return;
        }
        if (await fulfillCommon(route, pathname, () => currentServer)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await page.addInitScript(() =>
        localStorage.setItem('codex.prefs.locale', 'zh-CN'),
      );
      await page.goto(`${listener.url}/test/fixtures/workspace-state.html`);
      await page
        .locator('[data-fixture="preview"] .workspace-directory-preview__entries')
        .waitFor();
      await page
        .locator('[data-fixture="rail"] .paseo-workspace[data-host-id="win"]')
        .hover();
      await page
        .locator('[data-fixture="rail"] [data-workspace-verify="ws-win"]')
        .click();
      await expectConverged(page, 'verified');
      assert.equal(
        await page
          .locator(
            '[data-fixture="rail"] [data-host-id="win"][data-workspace-verification-state="verified"]',
          )
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-authority="verified"]')
          .count(),
        1,
      );
      assert.equal(
        await page
          .locator('[data-fixture="preview"] [data-workspace-verify="ws-win"]')
          .count(),
        0,
      );
      await page.screenshot({
        path: path.join(ARTIFACTS, 'rail-verify-converged.png'),
        fullPage: true,
      });
      await page.context().close();
    } finally {
      await browser.close();
      await vite.close();
      listener.server.closeAllConnections();
      await new Promise<void>((resolve) => listener.server.close(() => resolve()));
    }
  },
);

test(
  'Issue #440 delayed user-A Workspace responses cannot cross logout and user-B login',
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
    const releaseUserA = deferred<void>();
    try {
      const alice = workspace(
        'ws-alice',
        'win',
        'C:\\Users\\alice\\PrivateRepo',
        'verified',
      );
      const bob = workspace(
        'ws-bob',
        'win',
        'C:\\Users\\bob\\PublicRepo',
        'verified',
      );
      let phase: 'user-a' | 'user-b' = 'user-a';
      let currentServer = [
        workspace('ws-win', 'win', 'C:\\Projects\\Repo', null),
      ];
      let pendingUserA = 0;
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(10_000);
      await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (
          pathname === '/api/workspaces' &&
          route.request().method() === 'GET'
        ) {
          if (phase === 'user-a') {
            pendingUserA += 1;
            await releaseUserA.promise;
            currentServer = [alice];
            await route.fulfill({ json: { workspaces: [alice] } });
            return;
          }
          currentServer = [bob];
          await route.fulfill({ json: { workspaces: [bob] } });
          return;
        }
        if (await fulfillCommon(route, pathname, () => currentServer)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await page.addInitScript(() =>
        localStorage.setItem('codex.prefs.locale', 'zh-CN'),
      );
      await page.goto(`${listener.url}/test/fixtures/workspace-state.html`);
      await page.locator('[data-fixture-root]').waitFor();
      await page.waitForTimeout(100);
      assert.ok(pendingUserA > 0, 'user-A Workspace loads should be in flight');

      phase = 'user-b';
      await page.evaluate(async () => {
        window.__workspaceFixture?.setAuthUser(null);
        window.__workspaceFixture?.setAuthUser('user-b');
        await window.__workspaceFixture?.refresh();
      });
      await page
        .locator(
          '[data-fixture="new-session"] #new-session-workspace option[value="ws-bob"][data-workspace-verification-state="verified"]',
        )
        .waitFor({ state: 'attached' });
      await page
        .locator(
          '[data-fixture="fork"] #fork-workspace option[value="ws-bob"][data-workspace-verification-state="verified"]',
        )
        .waitFor({ state: 'attached' });
      await page
        .locator(
          '[data-fixture="delegation"] #delegation-target-workspace option[value="ws-bob"][data-workspace-verification-state="verified"]',
        )
        .waitFor({ state: 'attached' });
      await page
        .locator(
          '[data-fixture="preset"] [data-preset-workspace="step-1"] option[value="ws-bob"][data-workspace-verification-state="verified"]',
        )
        .waitFor({ state: 'attached' });
      await page
        .locator(
          '[data-fixture="delegation-review"] [data-workspace-verification-state="verified"]',
        )
        .waitFor({ state: 'attached' });
      assert.match(await page.locator('body').innerText(), /Users\\bob\\PublicRepo/);
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /Users\\alice\\PrivateRepo/,
      );

      const generationBeforeLateUserA = await page
        .locator('[data-fixture-root]')
        .getAttribute('data-state-generation');
      releaseUserA.resolve();
      await page.waitForTimeout(500);
      assert.equal(
        await page.locator('[data-fixture-root]').getAttribute('data-state-generation'),
        generationBeforeLateUserA,
      );
      assert.match(await page.locator('body').innerText(), /Users\\bob\\PublicRepo/);
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /Users\\alice\\PrivateRepo/,
      );
      await page.screenshot({
        path: path.join(ARTIFACTS, 'auth-scope-user-b.png'),
        fullPage: true,
      });
      await page.context().close();
    } finally {
      releaseUserA.resolve();
      await browser.close();
      await vite.close();
      listener.server.closeAllConnections();
      await new Promise<void>((resolve) => listener.server.close(() => resolve()));
    }
  },
);
