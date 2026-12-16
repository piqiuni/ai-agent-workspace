import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SessionDelegationBadge } from '../src/components/SessionDelegationBadge';
import { SessionUsageInspectorCard } from '../src/components/SessionUsageInspectorCard';
import { PaseoHostTree } from '../src/components/rail/PaseoHostTree';
import { setLocale } from '../src/i18n/store';
import type { Host, SessionSummary } from '../src/lib/api';
import {
  formatAbsoluteTimestamp,
  normalizeTimestamp,
} from '../src/lib/format';
import { readSessionIndexCache, writeSessionIndexCache } from '../src/lib/sessionIndexCache';
import { classifySessionUsageState } from '../src/lib/sessionUsage';
import { summarizeSessionNavigation } from '../src/lib/sessionNavigationPerf';
import type { PaseoHostNode } from '../src/lib/projectGroups';
import { buildSessionIndex, type SessionIndexFilters } from '../src/views/console/useSessionIndex';

Object.assign(globalThis, { React });
setLocale('en-US');

function host(id: string): Host {
  return {
    id,
    name: id,
    kind: 'local',
    status: 'online',
    lastSeenAt: null,
    error: null,
    serverVersion: null,
  };
}

function session(
  hostId: string,
  id: string,
  updatedAt: number,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    hostId,
    title: id,
    cwd: '/work/issue-356',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt,
    createdAt: updatedAt - 10_000,
    status: 'idle',
    model: 'gpt-6.3-astra',
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'hub-owned',
    ...overrides,
  };
}

function workspaceNode(
  hostId: string,
  sessions: SessionSummary[],
): PaseoHostNode {
  return {
    host: host(hostId),
    workspaces: [],
    unmanaged: [
      {
        workspaceKey: `${hostId}:/work/issue-356`,
        hostId,
        cwd: '/work/issue-356',
        name: 'issue-356',
        workspaceId: null,
        logicalProjectId: null,
        kind: null,
        branch: null,
        managed: false,
        sessions,
        status: {
          runningCount: sessions.filter((entry) => entry.status === 'running').length,
          approvalCount: 0,
          unreadCount: 0,
          sessionCount: sessions.length,
          latestUpdatedAt: sessions[0]?.updatedAt ?? 0,
        },
      },
    ],
    status: {
      runningCount: sessions.filter((entry) => entry.status === 'running').length,
      approvalCount: 0,
      unreadCount: 0,
      sessionCount: sessions.length,
      latestUpdatedAt: sessions[0]?.updatedAt ?? 0,
    },
  };
}

const allFilters: SessionIndexFilters = {
  hostFilter: 'all',
  search: '',
  archivedView: false,
  providerFilter: 'all',
  statusFilter: 'all',
  projectFilter: 'all',
};

test('#360 cache snapshots survive remounts and expire honestly', () => {
  const now = Date.now();
  const hostId = 'host-360';
  const sessions = Array.from({ length: 1_000 }, (_, index) =>
    session(hostId, `session-${index}`, now - index * 1_000, {
      provider: 'codex',
      nativeId: `native-${index}`,
    }),
  );
  const built = buildSessionIndex(
    [host(hostId)],
    new Map(),
    { sessions, nextCursor: null, warnings: [] },
    false,
  );
  const filterKey = JSON.stringify(['all', '', false, 'all', 'all', 'all']);
  writeSessionIndexCache(
    'user-360',
    filterKey,
    {
      sessionsByHost: built.sessionsByHost,
      knownSessionsByHost: built.sessionsByHost,
      warnings: built.warnings,
    },
    now,
  );

  const hot = readSessionIndexCache('user-360', filterKey, now + 20_000);
  assert.ok(hot);
  assert.equal(hot.stale, false);
  assert.equal(hot.sessionsByHost.get(hostId)?.length, 1_000);
  assert.notEqual(
    hot.sessionsByHost.get(hostId),
    built.sessionsByHost.get(hostId),
    'cache reads must not share mutable row arrays with the producer',
  );

  const stale = readSessionIndexCache(
    'user-360',
    filterKey,
    now + 60_000,
  );
  assert.ok(stale);
  assert.equal(stale.stale, true);
  assert.equal(
    readSessionIndexCache('user-360', filterKey, now + 301_000),
    null,
  );
  assert.equal(
    readSessionIndexCache('other-user', filterKey, now),
    null,
    'tenant-scoped cache keys never cross users',
  );
});

test('#356 activity, external ownership and delegations share one row snapshot', () => {
  const now = Date.now();
  const external = session('host-356', 'external-thread', now - 30_000, {
    status: 'running',
    liveOwner: 'external',
    externalBusy: true,
    externalActivity: {
      source: 'codex-writer-lock',
      observedAt: now - 5_000,
      expiresAt: now + 10_000,
    },
    delegationCount: 3,
    activeDelegationCount: 2,
  });
  const stale = session('host-356', 'stale-external', now - 90_000, {
    status: 'running',
    liveOwner: 'external',
    externalBusy: true,
    externalActivity: {
      source: 'codex-writer-lock',
      observedAt: now - 60_000,
      expiresAt: now - 10_000,
    },
  });
  const markup = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes: [workspaceNode('host-356', [external, stale])],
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

  assert.match(markup, /data-external-busy="true"/);
  assert.match(markup, /data-live-owner="external"/);
  assert.match(markup, /data-active-delegations="2"/);
  assert.match(markup, /External agent is running/);
  assert.match(markup, /title="[^"]*202\d/);
  assert.match(markup, /data-external-busy="false"/);
  assert.equal(
    normalizeTimestamp(external.updatedAt),
    now - 30_000,
    'rail rows keep the same millisecond activity source',
  );
  assert.ok(formatAbsoluteTimestamp(external.updatedAt).includes('202'));

  const badge = renderToStaticMarkup(
    createElement(SessionDelegationBadge, { count: 3, activeCount: 2 }),
  );
  assert.match(badge, /data-active-delegations="2"/);
  assert.match(badge, /2 active delegations/);
});

test('#356 usage distinguishes pending, unobserved, zero and unpriced', () => {
  const now = Date.now();
  assert.equal(
    classifySessionUsageState(null, { status: 'running', updatedAt: now }),
    'pending',
  );
  assert.equal(
    classifySessionUsageState(null, { status: 'idle', updatedAt: now - 30_000 }),
    'pending',
  );
  assert.equal(
    classifySessionUsageState(null, {
      status: 'idle',
      updatedAt: now - 3_600_000,
    }),
    'unobserved',
  );
  const row = {
    hostId: 'host-356',
    hostName: 'Host 356',
    provider: 'codex',
    sessionId: 'session-356',
    title: 'Session 356',
    workspaceLabel: 'issue-356',
    model: 'gpt-6.3-astra',
    turnCount: 2,
    inputTokens: 100,
    cachedInputTokens: 20,
    cacheWriteTokens: 0,
    outputTokens: 40,
    reasoningTokens: 0,
    totalTokens: 140,
    cacheHitRate: 20,
    nativeCostUsd: null,
    estimatedCostUsd: 0.01,
    displayCostUsd: 0.01,
    costSource: 'estimated',
    billingMode: 'api',
    startedAt: now - 60_000,
    lastActivityAt: now,
    syncedAt: now,
  };
  assert.equal(
    classifySessionUsageState(
      {
        session: { ...row, totalTokens: 0 },
        contextWindow: null,
        pricingApplied: { matchedRule: null, source: 'none', price: null },
        sampledAt: now,
      },
      null,
      now,
    ),
    'zero',
  );
  assert.equal(
    classifySessionUsageState(
      {
        session: { ...row, costSource: 'unpriced' },
        contextWindow: null,
        pricingApplied: { matchedRule: null, source: 'none', price: null },
        sampledAt: now,
      },
      null,
      now,
    ),
    'unpriced',
  );
  assert.equal(
    classifySessionUsageState(
      {
        session: row,
        contextWindow: null,
        pricingApplied: { matchedRule: 'builtin', source: 'builtin', price: null },
        sampledAt: now,
      },
      null,
      now,
    ),
    'observed',
  );

  const pending = renderToStaticMarkup(
    createElement(SessionUsageInspectorCard, {
      hostId: 'host-356',
      sessionId: 'session-356',
      session: session('host-356', 'session-356', now, {
        status: 'running',
      }),
      autoLoad: false,
    }),
  );
  assert.match(pending, /data-usage-state="pending"/);
  assert.match(pending, /Usage collection is pending/);
});

test('#360 navigation timing aggregation exposes p50/p95 without hiding samples', () => {
  const summary = summarizeSessionNavigation();
  assert.equal(summary.cold.count, 0);
  assert.equal(summary.hot.p50, null);
  assert.equal(summary.stale.p95, null);
});
