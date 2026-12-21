import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { listenOnEphemeralPort } from '../../server/test/ephemeral-port.js';
import type { Workspace, WorkspaceDeleteImpact } from '../src/lib/api';

const ARTIFACTS = path.resolve('artifacts/issue-440-workspace-delete');

function workspace(
  id: string,
  cwd: string,
  hostId = 'win',
  verified = true,
): Workspace {
  return {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: verified
      ? {
          id: `mapping-${id}`,
          hostId,
          workspaceId: id,
          localRoot: hostId === 'win' ? cwd : null,
          hostRoot: cwd,
          state: 'verified',
          platform: hostId === 'win' ? 'win32' : 'posix',
          caseSensitivity: hostId === 'win' ? 'insensitive' : 'sensitive',
          homePath: null,
          verifiedAt: 1,
          errorCode: null,
          error: null,
        }
      : null,
  };
}

function impact(
  fingerprint: string,
  targets: Workspace[],
  overrides: Partial<WorkspaceDeleteImpact> = {},
): WorkspaceDeleteImpact {
  return {
    revision: 'workspace-reference-snapshot-v1',
    workspaceId: 'ws-source',
    fingerprint,
    totalReferences: 3,
    references: [
      { table: 'delegations', column: 'target_workspace_id', count: 2 },
      { table: 'workspaces', column: 'parent_workspace_id', count: 1 },
    ],
    childWorkspaceIds: ['ws-child'],
    requiresResolution: true,
    allowedResolution: 'explicit_reparent',
    reparentTargets: targets,
    ...overrides,
  };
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

async function openDeletionDialog(page: Page, url: string) {
  await page.addInitScript(() =>
    localStorage.setItem('codex.prefs.locale', 'zh-CN'),
  );
  await page.goto(url);
  await page
    .locator('[data-managed-workspace="ws-source"] .project-workspace-row__remove')
    .click();
  await page.locator('[data-workspace-delete-dialog="ws-source"]').waitFor();
}

async function fulfillBase(route: Route, pathname: string): Promise<boolean> {
  if (pathname === '/api/projects' && route.request().method() === 'GET') {
    await route.fulfill({ json: { projects: [] } });
    return true;
  }
  if (
    pathname.startsWith('/api/user-memory') &&
    route.request().method() === 'GET'
  ) {
    await route.fulfill({ json: { snapshots: [] } });
    return true;
  }
  return false;
}

test(
  'Issue #440 referenced Workspace deletion previews impact and requires an explicit verified alias',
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
      const source = workspace('ws-source', 'C:\\Projects\\Source');
      const alias = workspace('ws-alias', 'C:\\Projects\\Source\\');
      const fingerprint = 'a'.repeat(64);
      let serverWorkspaces = [source, alias];
      let deleteBody: Record<string, unknown> | null = null;
      let deleteCalls = 0;
      let workspaceRefreshCalls = 0;
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(10_000);
      await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (
          pathname === '/api/workspaces/ws-source/delete-impact' &&
          route.request().method() === 'GET'
        ) {
          await route.fulfill({ json: { impact: impact(fingerprint, [alias]) } });
          return;
        }
        if (
          pathname === '/api/workspaces/ws-source' &&
          route.request().method() === 'DELETE'
        ) {
          deleteCalls += 1;
          deleteBody = route.request().postDataJSON() as Record<string, unknown>;
          serverWorkspaces = [alias];
          const snapshot = impact(fingerprint, []);
          const { reparentTargets: _targets, ...referenceSnapshot } = snapshot;
          await route.fulfill({
            json: {
              ok: true,
              deletion: {
                reparented: true,
                targetWorkspaceId: 'ws-alias',
                snapshot: referenceSnapshot,
              },
            },
          });
          return;
        }
        if (pathname === '/api/workspaces' && route.request().method() === 'GET') {
          workspaceRefreshCalls += 1;
          await route.fulfill({ json: { workspaces: serverWorkspaces } });
          return;
        }
        if (await fulfillBase(route, pathname)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await openDeletionDialog(
        page,
        `${listener.url}/test/fixtures/workspace-deletion.html`,
      );
      const dialog = page.locator('[data-workspace-delete-dialog="ws-source"]');
      assert.equal(await dialog.getAttribute('data-workspace-delete-requires-resolution'), 'true');
      assert.equal(await dialog.getAttribute('data-workspace-delete-fingerprint'), fingerprint);
      assert.match(await dialog.locator('[data-workspace-delete-references]').innerText(), /delegations/);
      const target = dialog.locator('[data-workspace-delete-target]');
      assert.deepEqual(
        await target.locator('option').allTextContents(),
        ['选择已验证的工作区别名', 'C:\\Projects\\Source\\'],
      );
      const confirm = dialog.locator('[data-workspace-delete-confirm]');
      const submit = dialog.locator('[data-workspace-delete-submit]');
      assert.equal(await confirm.isDisabled(), true);
      assert.equal(await submit.isDisabled(), true);
      await target.selectOption('ws-alias');
      assert.equal(await confirm.isEnabled(), true);
      assert.equal(await submit.isDisabled(), true);
      await confirm.check();
      assert.equal(await submit.isEnabled(), true);
      await page.screenshot({
        path: path.join(ARTIFACTS, 'referenced-delete-preview.png'),
        fullPage: true,
      });
      await submit.click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(deleteCalls, 1);
      assert.deepEqual(deleteBody, {
        confirm: true,
        expectedFingerprint: fingerprint,
        reparentToWorkspaceId: 'ws-alias',
      });
      assert.ok(workspaceRefreshCalls >= 1);
      assert.equal(
        await page.locator('[data-managed-workspace="ws-source"]').count(),
        0,
      );
      assert.equal(
        await page.locator('[data-managed-workspace="ws-alias"]').count(),
        1,
      );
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
  'Issue #440 stale delete fingerprint refreshes the impact without replaying the write',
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
      const source = workspace('ws-source', 'C:\\Projects\\Source');
      const firstAlias = workspace('ws-alias-a', 'C:\\Projects\\Source\\');
      const secondAlias = workspace('ws-alias-b', 'C:\\Projects\\Alias');
      const firstFingerprint = '1'.repeat(64);
      const secondFingerprint = '2'.repeat(64);
      const bodies: Array<Record<string, unknown> | null> = [];
      let serverWorkspaces = [source, firstAlias, secondAlias];
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(10_000);
      await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (
          pathname === '/api/workspaces/ws-source/delete-impact' &&
          route.request().method() === 'GET'
        ) {
          await route.fulfill({
            json: { impact: impact(firstFingerprint, [firstAlias, secondAlias]) },
          });
          return;
        }
        if (
          pathname === '/api/workspaces/ws-source' &&
          route.request().method() === 'DELETE'
        ) {
          bodies.push(route.request().postDataJSON() as Record<string, unknown>);
          if (bodies.length === 1) {
            await route.fulfill({
              status: 409,
              json: {
                error: 'Workspace references changed',
                code: 'workspace_references_changed',
                impact: impact(secondFingerprint, [secondAlias]),
              },
            });
            return;
          }
          serverWorkspaces = [secondAlias];
          const snapshot = impact(secondFingerprint, []);
          const { reparentTargets: _targets, ...referenceSnapshot } = snapshot;
          await route.fulfill({
            json: {
              ok: true,
              deletion: {
                reparented: true,
                targetWorkspaceId: 'ws-alias-b',
                snapshot: referenceSnapshot,
              },
            },
          });
          return;
        }
        if (pathname === '/api/workspaces' && route.request().method() === 'GET') {
          await route.fulfill({ json: { workspaces: serverWorkspaces } });
          return;
        }
        if (await fulfillBase(route, pathname)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await openDeletionDialog(
        page,
        `${listener.url}/test/fixtures/workspace-deletion.html`,
      );
      const dialog = page.locator('[data-workspace-delete-dialog="ws-source"]');
      await dialog.locator('[data-workspace-delete-target]').selectOption('ws-alias-a');
      await dialog.locator('[data-workspace-delete-confirm]').check();
      await dialog.locator('[data-workspace-delete-submit]').click();
      await dialog.locator('[data-workspace-delete-conflict="stale"]').waitFor();
      assert.equal(bodies.length, 1);
      assert.equal(
        await dialog.getAttribute('data-workspace-delete-fingerprint'),
        secondFingerprint,
      );
      assert.equal(
        await dialog.locator('[data-workspace-delete-target]').inputValue(),
        '',
      );
      assert.equal(
        await dialog.locator('[data-workspace-delete-confirm]').isChecked(),
        false,
      );
      assert.equal(
        await dialog.locator('[data-workspace-delete-submit]').isDisabled(),
        true,
      );
      await page.waitForTimeout(200);
      assert.equal(bodies.length, 1, 'stale response must not auto-replay DELETE');
      assert.match(
        await dialog.locator('[data-workspace-delete-conflict="stale"]').innerText(),
        /预览后工作区状态已变化/,
      );
      await page.screenshot({
        path: path.join(ARTIFACTS, 'stale-delete-impact-refreshed.png'),
        fullPage: true,
      });
      await dialog.locator('[data-workspace-delete-target]').selectOption('ws-alias-b');
      await dialog.locator('[data-workspace-delete-confirm]').check();
      await dialog.locator('[data-workspace-delete-submit]').click();
      await dialog.waitFor({ state: 'detached' });
      assert.equal(bodies.length, 2);
      assert.deepEqual(bodies[1], {
        confirm: true,
        expectedFingerprint: secondFingerprint,
        reparentToWorkspaceId: 'ws-alias-b',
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
  'Issue #440 referenced Workspace without an eligible verified alias cannot be deleted from Web',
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
      const unsafeTargets = [
        workspace('ws-unverified', 'C:\\Projects\\Source', 'win', false),
        workspace('ws-other-host', 'C:\\Projects\\Source', 'zgca', true),
      ];
      const page = await browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page.setDefaultTimeout(10_000);
      await page.route('**/api/**', async (route) => {
        const pathname = new URL(route.request().url()).pathname;
        if (!pathname.startsWith('/api/')) return route.continue();
        if (
          pathname === '/api/workspaces/ws-source/delete-impact' &&
          route.request().method() === 'GET'
        ) {
          await route.fulfill({
            json: {
              impact: impact('f'.repeat(64), unsafeTargets),
            },
          });
          return;
        }
        if (await fulfillBase(route, pathname)) return;
        await route.fulfill({
          status: 404,
          json: { error: 'fixture endpoint not mocked', code: 'not_found' },
        });
      });
      await openDeletionDialog(
        page,
        `${listener.url}/test/fixtures/workspace-deletion.html`,
      );
      const dialog = page.locator('[data-workspace-delete-dialog="ws-source"]');
      await dialog.locator('[data-workspace-delete-no-target]').waitFor();
      assert.equal(
        await dialog.locator('[data-workspace-delete-target]').count(),
        0,
      );
      assert.equal(
        await dialog.locator('[data-workspace-delete-confirm]').isDisabled(),
        true,
      );
      assert.equal(
        await dialog.locator('[data-workspace-delete-submit]').isDisabled(),
        true,
      );
      assert.match(
        await dialog.locator('[data-workspace-delete-no-target]').innerText(),
        /同一 Host 上没有已验证的别名/,
      );
      await page.context().close();
    } finally {
      await browser.close();
      await vite.close();
      listener.server.closeAllConnections();
      await new Promise<void>((resolve) => listener.server.close(() => resolve()));
    }
  },
);
