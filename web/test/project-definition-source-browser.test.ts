import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

test('definition source recovery previews and confirms one candidate explicitly', {
  timeout: 90_000,
}, async t => {
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH
        ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH }
        : process.env.PLAYWRIGHT_CHANNEL || process.platform === 'win32'
          ? { channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' }
          : {}),
    });
  } catch (error) {
    t.skip(`Browser unavailable: ${String(error)}`);
    return;
  }

  const server = await createServer({
    configFile: path.resolve('web/vite.config.ts'),
    server: { host: '127.0.0.1', port: 19457, open: false },
    logLevel: 'error',
  });
  try {
    await server.listen();
  } catch (error) {
    await browser.close();
    await server.close();
    throw error;
  }

  const address = server.httpServer!.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/test/fixtures/project-definition-source.html`;
  fs.mkdirSync('.artifacts/project-definition-source', { recursive: true });
  let bound = false;
  let previews = 0;
  let confirms = 0;
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const errors: string[] = [];
    const consoleMessages: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => consoleMessages.push(`${message.type()}: ${message.text()}`));
    await page.route('**/api/**', async route => {
      const request = route.request();
      const pathname = new URL(request.url()).pathname;
      if (!pathname.startsWith('/api/')) return route.continue();
      const json = (body: unknown, status = 200) => route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
      if (pathname.endsWith('/pm/definition')) {
        return json({
          revision: 'project-definition-selection-v1',
          projectId: 'project',
          hubProjectId: 'project',
          bindingWorkspaceId: bound ? 'workspace-a' : null,
          candidates: [
            {
              workspaceId: 'workspace-a',
              hostId: 'local',
              kind: 'checkout',
              branch: 'main',
              label: '/project-a',
              source: 'project-v2',
              available: true,
              freshness: 'fresh',
              sampledAt: 1,
              hasProjectYaml: true,
              hasLegacyPmJson: false,
              conflictCodes: [],
              diagnostics: [],
            },
            {
              workspaceId: 'workspace-b',
              hostId: 'remote',
              kind: 'worktree',
              branch: 'feat/recovery',
              label: '/project-b',
              source: 'unknown',
              available: false,
              freshness: 'unknown',
              sampledAt: null,
              hasProjectYaml: false,
              hasLegacyPmJson: false,
              conflictCodes: [],
              diagnostics: [],
            },
          ],
          selected: null,
          requiresWorkspaceSelection: !bound,
          archive: {
            projectId: 'project',
            state: 'active',
            archivedAt: null,
            reason: null,
          },
        });
      }
      if (pathname.endsWith('/definition/source/preview')) {
        previews++;
        const body = request.postDataJSON();
        assert.equal(body.workspaceId, 'workspace-a');
        assert.match(body.operationId, /^[0-9a-f-]{36}$/);
        return json({
          revision: 'project-definition-source-preview-v1',
          operationId: body.operationId,
          projectId: 'project',
          previewDigest: 'reviewed-source-digest',
          target: {
            projectId: 'project',
            workspaceId: 'workspace-a',
            hostId: 'local',
          },
          binding: {
            currentWorkspaceId: null,
            nextWorkspaceId: 'workspace-a',
            changed: true,
          },
          source: 'project-v2',
          conflicts: [],
          diagnostics: [],
        });
      }
      if (pathname.endsWith('/definition/source/confirm')) {
        confirms++;
        const body = request.postDataJSON();
        assert.equal(body.workspaceId, 'workspace-a');
        assert.equal(body.previewDigest, 'reviewed-source-digest');
        bound = true;
        return json({
          revision: 'project-definition-source-confirm-v1',
          operationId: body.operationId,
          projectId: 'project',
          workspaceId: 'workspace-a',
          changed: true,
        });
      }
      if (pathname.endsWith('/pm/config')) return json({
        config: {
          projectId: 'project',
          mode: 'markdown',
          mdRoot: '.sovrel',
          githubRepo: null,
          githubProjectNumber: null,
        },
      });
      if (pathname.endsWith('/pm/capabilities')) return json({
        capabilities: {
          markdown: { available: true, mdRoot: '.sovrel', hasRoadmap: false },
          github: { available: false, authenticated: false, missingScopes: [] },
        },
      });
      if (pathname.endsWith('/pm/board')) return json({ items: [], conflicts: [] });
      if (pathname.endsWith('/pm/phases')) return json({ phases: [] });
      if (pathname.endsWith('/pm/docs')) return json({ docs: [] });
      if (pathname.endsWith('/pm/runs')) return json({ runs: [] });
      if (pathname.endsWith('/pm/context/search')) return json({
        candidates: [],
        total: 0,
        diagnostics: { clippedSources: 0, limited: false },
      });
      if (pathname.endsWith('/pm/artifacts')) return json({ versions: [] });
      return json({});
    });

    await page.goto(url);
    const panel = page.getByTestId('project-definition-source');
    await panel.waitFor({ timeout: 15_000 }).catch(async cause => {
      throw new Error(
        `${String(cause)}\n${errors.join('\n')}\n${consoleMessages.join('\n')}\n${await page.content()}`,
      );
    });
    assert.equal(await panel.locator('[data-definition-workspace]').count(), 2);
    assert.equal(await page.locator('.plan-subtabs').isHidden(), true);
    assert.equal(await page.getByTestId('project-definition-confirm').isDisabled(), true);

    await page.locator('[data-definition-workspace="workspace-a"]').click();
    await page.getByTestId('project-definition-preview-source').click();
    await page.getByTestId('project-definition-preview').waitFor();
    assert.equal(previews, 1);
    assert.equal(await page.getByTestId('project-definition-confirm').isDisabled(), false);
    await page.getByTestId('project-definition-confirm').click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(confirms, 1);
    assert.equal(await page.locator('.plan-subtabs').isVisible(), true);
    assert.equal(await page.getByTestId('plan-view').isVisible(), true);
    await page.waitForTimeout(600);
    assert.equal(await page.getByRole('alert').count(), 0);

    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
      await page.screenshot({
        path: `.artifacts/project-definition-source/recovered-${width}.png`,
        fullPage: true,
      });
    }
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
    await server.close();
  }
});
