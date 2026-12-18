import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const {
  configureHubClient,
  createHubClient,
} = await import('../src/lib/api');
const { fetchSessionRelations } = await import(
  '../src/lib/sessionRelationClient'
);
const {
  boundedDelegationCount,
  delegationCountLabel,
  projectSessionRelation,
  relationIndexSessionId,
  sourceNavigation,
} = await import('../src/lib/sessionRelations');
const { SessionRelationDetails, SessionRelationSection } = await import(
  '../src/components/worker/SessionRelationSection'
);
const { WorkerLauncher } = await import('../src/components/worker/WorkerLauncher');
const { WorkerCost } = await import('../src/components/worker/WorkerCost');
const { WorkerReview } = await import('../src/components/worker/WorkerReview');
const { SessionDelegationBadge } = await import(
  '../src/components/SessionDelegationBadge'
);
const { setLocale } = await import('../src/i18n/store');

setLocale('en-US');

const identityKey =
  'conversation:v1:["codex","default","host-query","session-query"]';
const sourceKey = 'conversation:v1:["codex","default","host-origin","session-origin"]';

function relation(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    source: {
      identityKey: sourceKey,
      hostId: 'host-origin',
      sessionId: 'session-origin',
      resolution: 'fork',
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    },
    target: {
      identityKey,
      hostId: 'host-query',
      sessionId: 'session-query',
      resolution: 'bound',
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    },
    availability: {
      source: { state: 'reachable' },
      target: { state: 'offline' },
    },
    delegationCount: 3,
    ...overrides,
  };
}

test('relation projection distinguishes bound, unbound and invalid sources', () => {
  const bound = projectSessionRelation(relation());
  assert.equal(bound.state, 'bound');
  assert.equal(bound.source?.hostId, 'host-origin');
  assert.equal(bound.source?.sessionId, 'session-origin');
  assert.equal(bound.source?.resolution, 'fork');
  assert.equal(bound.availability.source.state, 'reachable');
  assert.equal(bound.availability.target.state, 'offline');
  assert.equal(bound.delegationCount, 3);

  const unbound = projectSessionRelation({
    source: null,
    target: relation().target,
    availability: { source: false, target: true },
    delegationCount: 0,
  });
  assert.equal(unbound.state, 'unbound');
  assert.equal(unbound.source, null);
  assert.equal(unbound.target?.archived, false);
  assert.deepEqual(sourceNavigation(unbound), {
    openable: false,
    reason: 'unbound',
  });

  const invalid = projectSessionRelation({
    source: {
      identityKey: 'conversation:v1:["codex","default","",""]',
      hostId: '',
      sessionId: '',
      resolution: 'bound',
      archived: false,
    },
    availability: { source: true, target: true },
  });
  assert.equal(invalid.state, 'invalid');
  assert.deepEqual(sourceNavigation(invalid), {
    openable: false,
    reason: 'invalid',
  });
});

test('source navigation fails closed for archived and offline origins', () => {
  const reachable = projectSessionRelation(relation());
  assert.deepEqual(sourceNavigation(reachable), { openable: true, reason: null });

  const archived = projectSessionRelation(
    relation({
      source: {
        ...(relation().source as Record<string, unknown>),
        archived: true,
        archivedBy: [{ identityKey: sourceKey }],
      },
    }),
  );
  assert.deepEqual(sourceNavigation(archived), {
    openable: false,
    reason: 'archived',
  });

  const offline = projectSessionRelation(
    relation({ availability: { source: 'offline', target: 'reachable' } }),
  );
  assert.deepEqual(sourceNavigation(offline), {
    openable: false,
    reason: 'offline',
  });

  const unknown = projectSessionRelation(
    relation({ availability: { source: null, target: null } }),
  );
  assert.deepEqual(sourceNavigation(unknown), {
    openable: false,
    reason: 'unknown',
  });
});

test('delegation counts stay bounded and index badges do not fetch graphs', () => {
  assert.equal(boundedDelegationCount(250), 99);
  assert.equal(boundedDelegationCount(-4), 0);
  assert.equal(boundedDelegationCount(Number.NaN), 0);
  assert.equal(delegationCountLabel(3), '3');
  assert.equal(delegationCountLabel(250), '99+');
  assert.equal(delegationCountLabel(0), null);
  assert.equal(projectSessionRelation(relation({ delegationCount: 320 })).delegationCount, 99);
  assert.equal(
    relationIndexSessionId({
      identityKey: 'conversation:v1:["agy","default","host-a","native-thread"]',
      hostId: 'host-a',
      sessionId: 'native-thread',
      resolution: 'bound',
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    }),
    'agy:native-thread',
  );

  const markup = renderToStaticMarkup(
    createElement(SessionDelegationBadge, { count: 250 }),
  );
  assert.match(markup, /session-delegations/);
  assert.match(markup, /99\+/);
  assert.equal(
    renderToStaticMarkup(createElement(SessionDelegationBadge, { count: 0 })),
    '',
  );
});

test('relation client performs one read-only GET and no Provider or write call', async () => {
  const calls: Array<{ method: string; url: string }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (url, init) => {
        calls.push({
          method: (init?.method ?? 'GET').toUpperCase(),
          url: String(url),
        });
        return new Response(JSON.stringify(relation()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    }),
  );

  const payload = await fetchSessionRelations(identityKey);
  assert.equal(payload.source?.hostId, 'host-origin');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.match(calls[0].url, /^\/api\/sessions\/relations\?identityKey=/);
  assert.doesNotMatch(calls[0].url, /providers|messages|interrupt|approvals/);
});

test('extracted worker blocks retain their visible controls', () => {
  const delegation = {
    id: 'delegation-1',
    status: 'planned',
    taskPrompt: 'Update the relation inspector',
  } as never;
  const launcher = renderToStaticMarkup(
    createElement(WorkerLauncher, {
      delegations: [delegation],
      selected: 'delegation-1',
      taskPrompt: 'Update the relation inspector',
      busy: false,
      onSelect: () => {},
      onPrompt: () => {},
      onStart: () => {},
    }),
  );
  assert.match(launcher, /worker-launcher/);
  assert.match(launcher, /Dispatch worker/);
  assert.match(launcher, /worker-launcher__prompt/);

  const cost = renderToStaticMarkup(
    createElement(WorkerCost, {
      activeUsage: null,
      rows: [
        {
          plan: delegation,
          runs: [{ execution: { executionId: 'run-1' } }],
          tokens: 120,
          unknownTokens: false,
          usage: null,
        },
      ],
      onOpenLog: () => {},
    }),
  );
  assert.match(cost, /worker-cost/);
  assert.match(cost, /Log/);

  const review = renderToStaticMarkup(
    createElement(WorkerReview, {
      worker: {
        execution: { executionId: 'run-1' },
        worker: { worktree: { changedFiles: ['a.ts'] } },
      } as never,
      review: {
        state: 'draft',
        delegationId: 'delegation-1',
        executionId: 'run-1',
        id: 'review-1',
        treeHash: 'tree-1',
        sourceBranch: 'main',
        sourceHead: 'abc123',
        workerBranch: 'worker',
        workerHead: 'def456',
        workerBaseCommit: 'abc123',
        candidateBranch: null,
        candidateCommit: null,
        error: null,
      } as never,
      error: '',
      loading: false,
      busy: false,
      checked: false,
      onChecked: () => {},
      onConfirm: () => {},
      onCreateCandidate: () => {},
      onAbandon: () => {},
      onClose: () => {},
    }),
  );
  assert.match(review, /worker-review/);
  assert.match(review, /Confirm review snapshot/);
  assert.match(review, /checkbox/);
});

test('relation details gate the open button and the section starts collapsed', () => {
  const bound = projectSessionRelation(relation());
  const openable = renderToStaticMarkup(
    createElement(SessionRelationDetails, {
      projection: bound,
      onOpenSession: () => {},
    }),
  );
  assert.match(openable, /Open source session/);
  assert.match(openable, /host-origin/);

  const archived = projectSessionRelation(
    relation({
      source: { ...(relation().source as Record<string, unknown>), archived: true },
    }),
  );
  const archivedMarkup = renderToStaticMarkup(
    createElement(SessionRelationDetails, {
      projection: archived,
      onOpenSession: () => {},
    }),
  );
  assert.doesNotMatch(archivedMarkup, /Open source session/);
  assert.match(archivedMarkup, /source is archived/);

  const offline = projectSessionRelation(
    relation({ availability: { source: 'offline', target: 'reachable' } }),
  );
  const offlineMarkup = renderToStaticMarkup(
    createElement(SessionRelationDetails, {
      projection: offline,
      onOpenSession: () => {},
    }),
  );
  assert.doesNotMatch(offlineMarkup, /Open source session/);
  assert.match(offlineMarkup, /source Host is offline/);

  const unbound = projectSessionRelation({
    source: null,
    target: {
      identityKey,
      hostId: 'host-query',
      sessionId: 'session-query',
      resolution: 'bound',
      archived: true,
      archivedBy: [],
      archivedByUnresolved: false,
    },
    availability: { source: 'unknown', target: 'reachable' },
    delegationCount: 0,
  });
  const unboundMarkup = renderToStaticMarkup(
    createElement(SessionRelationDetails, {
      projection: unbound,
      onOpenSession: () => {},
    }),
  );
  assert.doesNotMatch(unboundMarkup, /Open source session/);
  assert.match(unboundMarkup, /Current session archived/);
  assert.match(unboundMarkup, /no bound source session/);
  assert.doesNotMatch(unboundMarkup, /Not linked/);
  assert.doesNotMatch(unboundMarkup, /Availability/);

  const unboundClean = projectSessionRelation({
    source: null,
    target: {
      identityKey,
      hostId: 'host-query',
      sessionId: 'session-query',
      resolution: 'bound',
      archived: false,
      archivedBy: [],
      archivedByUnresolved: false,
    },
    availability: { source: 'unknown', target: 'reachable' },
    delegationCount: 0,
  });
  const unboundCleanMarkup = renderToStaticMarkup(
    createElement(SessionRelationDetails, {
      projection: unboundClean,
      onOpenSession: () => {},
    }),
  );
  assert.match(unboundCleanMarkup, /no bound source session/);
  assert.doesNotMatch(unboundCleanMarkup, /worker-source__grid/);
  assert.doesNotMatch(unboundCleanMarkup, /Not linked/);
  assert.doesNotMatch(unboundCleanMarkup, /source unknown/);

  const collapsed = renderToStaticMarkup(
    createElement(SessionRelationSection, {
      identityKey,
      delegationCount: 3,
      onOpenSession: () => {},
    }),
  );
  assert.match(collapsed, /aria-expanded="false"/);
  assert.match(collapsed, /3 delegations/);
  assert.doesNotMatch(collapsed, /worker-source__body/);
});

test('expanded relation stays inside desktop and mobile viewports', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge',
    });
  } catch {
    context.skip('Chromium/Edge is unavailable for the relation layout fixture');
    return;
  }

  const projection = projectSessionRelation(
    relation({
      source: {
        ...(relation().source as Record<string, unknown>),
        hostId: 'host-origin-with-a-deliberately-long-machine-name',
        sessionId: 'session-origin-with-a-deliberately-long-native-thread-id',
        archived: true,
        archivedBy: [{ identityKey: sourceKey }],
      },
      delegationCount: 250,
    }),
  );
  const details = renderToStaticMarkup(
    createElement(SessionRelationDetails, {
      projection,
      onOpenSession: () => {},
    }),
  );
  const html = `
    <style>${loadCss('theme.css', 'components.css')}</style>
    <section class="worker-panel" aria-label="Source">
      <div class="worker-panel__body">
        <section class="worker-source">
          <button type="button" class="worker-source__toggle" aria-expanded="true">
            Source <span class="worker-source__count">99+ delegations</span>
          </button>
          ${details}
        </section>
      </div>
    </section>
  `;

  try {
    const page = await browser.newPage();
    for (const theme of ['dark', 'light'] as const) {
      for (const viewport of [
        { width: 1440, height: 900 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(viewport);
        await page.setContent(html);
        await page.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
        }, theme);
        assert.equal(
          await page.evaluate(
            () => document.documentElement.scrollWidth > window.innerWidth,
          ),
          false,
          `${theme} ${viewport.width}px must not scroll horizontally`,
        );
        const overflow = await page.evaluate(() =>
          Array.from(
            document.querySelectorAll(
              '.worker-panel, .worker-panel__body, .worker-source, .worker-source__grid, .worker-source__reason',
            ),
          ).flatMap((element) => {
            const rect = element.getBoundingClientRect();
            return rect.left < 0 || rect.right > window.innerWidth + 0.5
              ? [`${element.className}: ${rect.left}-${rect.right}`]
              : [];
          }),
        );
        assert.deepEqual(overflow, [], `${theme} ${viewport.width}px overflow`);
      }
    }
  } finally {
    await browser.close();
  }
});
