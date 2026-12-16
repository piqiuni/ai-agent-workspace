import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import { PaseoHostTree } from '../src/components/rail/PaseoHostTree';
import type { Host, SessionSummary } from '../src/lib/api';
import type { PaseoHostNode } from '../src/lib/projectGroups';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
setLocale('en-US');

const here = path.dirname(fileURLToPath(import.meta.url));
const styles = loadCss(
  'theme.css',
  'components.css',
  'components/32-paseo-nav.css',
  'components/43-sidebar-chat-layout.css',
);

function host(): Host {
  return {
    id: 'host-356',
    name: 'Host 356',
    kind: 'local',
    status: 'online',
    lastSeenAt: null,
    error: null,
    serverVersion: null,
  };
}

function session(): SessionSummary {
  const now = Date.now();
  return {
    id: 'thread-356',
    hostId: 'host-356',
    title: 'Long-running refactor with live subagents',
    cwd: '/work/issue-356',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: now - 90_000,
    createdAt: now - 3_600_000,
    status: 'running',
    model: 'gpt-6.3-astra',
    reasoningEffort: null,
    preview: null,
    liveOwner: 'external',
    ownership: 'native-external',
    externalBusy: true,
    externalActivity: {
      source: 'codex-writer-lock',
      observedAt: now - 5_000,
      expiresAt: now + 10_000,
    },
    delegationCount: 4,
    activeDelegationCount: 2,
  };
}

function hostNode(): PaseoHostNode {
  const entry = session();
  return {
    host: host(),
    workspaces: [],
    unmanaged: [
      {
        workspaceKey: 'host-356:/work/issue-356',
        hostId: 'host-356',
        cwd: '/work/issue-356',
        name: 'issue-356',
        workspaceId: null,
        logicalProjectId: null,
        kind: null,
        branch: null,
        managed: false,
        sessions: [entry],
        status: {
          runningCount: 1,
          approvalCount: 0,
          unreadCount: 0,
          sessionCount: 1,
          latestUpdatedAt: entry.updatedAt ?? 0,
        },
      },
    ],
    status: {
      runningCount: 1,
      approvalCount: 0,
      unreadCount: 0,
      sessionCount: 1,
      latestUpdatedAt: entry.updatedAt ?? 0,
    },
  };
}

test("#356 rail row keeps external ownership and time labels at 1440/390", async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for the rail layout fixture');
    return;
  }

  try {
    const markup = renderToStaticMarkup(
      createElement(PaseoHostTree, {
        hostNodes: [hostNode()],
        selectedWorkspaceKey: null,
        collapsedHosts: new Set(),
        expandedUnmanaged: new Set(['host-356']),
        expandedWorkspaces: new Set(['host-356:/work/issue-356']),
        onToggleHost: () => {},
        onToggleUnmanaged: () => {},
        onSelectWorkspace: () => {},
        onAddWorkspace: () => {},
        onNewSessionForWorkspace: () => {},
      }),
    );
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.setContent(
      `<style>${styles}</style><aside class="rail rail--drawer" style="display:flex;position:relative;width:320px;height:220px">${markup}</aside>`,
      { waitUntil: 'domcontentloaded' },
    );
    await page.locator('.paseo-session-row').waitFor();

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        rowWidth: document.querySelector('.paseo-session-row')?.getBoundingClientRect().width ?? 0,
        rowDisplay:
          document.querySelector('.paseo-session-row') instanceof HTMLElement
            ? getComputedStyle(document.querySelector('.paseo-session-row')!).display
            : '',
        rowVisibility:
          document.querySelector('.paseo-session-row') instanceof HTMLElement
            ? getComputedStyle(document.querySelector('.paseo-session-row')!).visibility
            : '',
        rowHeight: document.querySelector('.paseo-session-row')?.getBoundingClientRect().height ?? 0,
        external: document.querySelector('.paseo-session-row__owner')?.textContent ?? '',
        delegations:
          document.querySelector('.session-delegations')?.getAttribute('data-active-delegations') ?? '',
        activityTitle:
          document.querySelector('.paseo-session-row__time')?.getAttribute('title') ?? '',
      }));
      assert.ok(metrics.scrollWidth <= metrics.innerWidth + 1, `${width}px has no page overflow`);
      assert.ok(metrics.rowWidth > 0, `${width}px row metrics: ${JSON.stringify(metrics)}`);
      assert.equal(metrics.external, 'external');
      assert.equal(metrics.delegations, '2');
      assert.match(metrics.activityTitle, /202\d/);

      fs.mkdirSync(path.join(here, '../../smoke-artifacts/issue-356'), { recursive: true });
      await page.screenshot({
        path: path.join(here, `../../smoke-artifacts/issue-356/rail-${width}.png`),
      });
    }
  } finally {
    await browser.close();
  }
});
