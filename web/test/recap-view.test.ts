import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, translate } from '../src/i18n/store';
import { recapEn, recapZh } from '../src/i18n/recapCatalogs';
import {
  DEFAULT_RECAP_SCOPE,
  type RecapDocumentRecord,
  type RecapRevisionRecord,
  type RecapSettings,
} from '../src/lib/api/recap';

Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  isBuiltInActivityId,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar } = await import('../src/views/shell/ActivityBar');
const { RecapMarkdown, parseRecapSessionLink } = await import('../src/views/recap/recapMarkdown');
const { RecapView } = await import('../src/views/recap/RecapView');

const SAMPLE_SETTINGS: RecapSettings = {
  scope: DEFAULT_RECAP_SCOPE,
  timeZone: 'UTC',
  cutoverHour: 0,
  executorKind: 'cli-agent',
  cliHostId: 'h-local',
  cliProvider: 'codex',
  cliModel: null,
  cliEffort: null,
  promptTemplate: 'Summarize my day.',
  timeoutMs: 120_000,
};

const SAMPLE_DOC: RecapDocumentRecord = {
  userId: 'u1',
  periodKind: 'daily',
  periodKey: '2026-07-01',
  timeZone: 'UTC',
  cutoverHour: 0,
  scope: DEFAULT_RECAP_SCOPE,
  coverage: {
    windowStartIso: '2026-07-01T00:00:00.000Z',
    windowEndIso: '2026-07-02T00:00:00.000Z',
    durationHours: 24,
    hostCoverage: [
      { hostId: 'h-local', hostName: 'Local Dev', status: 'collected', sessionCount: 2, approximateCount: 0 },
      { hostId: 'h-off', hostName: 'Laptop SSH', status: 'offline', sessionCount: 0, approximateCount: 0, reason: 'host_offline' },
    ],
    breakdown: {
      sovrelCli: 2, directModels: 0, meetings: 0, externalSessions: 0,
      totalSessions: 2, totalItems: 2, excludedRecapSelf: 1, excludedSideChats: 0,
      excludedByFilter: 0, approximateCount: 0,
    },
    warnings: ['Laptop SSH: offline'],
  },
  executor: {
    kind: 'cli-agent',
    hostId: 'h-local',
    provider: 'codex',
    model: null,
    effort: null,
    readOnly: true,
    sessionId: 'gen-1',
  },
  generatedMarkdown: [
    '## Summary',
    '',
    '- Reviewed [Store Refactor](sovrel://session/codex:h-local:sess-1)',
    '- Unsafe [Click](javascript:alert(1)) stays plain text',
  ].join('\n'),
  notesMarkdown: 'Keep this personal note.',
  fullMarkdown: '---\nperiod: 2026-07-01\n---\n\nKeep this personal note.',
  revision: 2,
  status: 'partial',
  createdAt: 1000,
  updatedAt: 2000,
};

const SAMPLE_REVISIONS: RecapRevisionRecord[] = [
  {
    id: 'rev-2',
    userId: 'u1',
    periodKind: 'daily',
    periodKey: '2026-07-01',
    revision: 2,
    previousMarkdown: 'old line',
    nextMarkdown: 'new line',
    reason: 'notes_updated',
    executor: SAMPLE_DOC.executor,
    coverage: SAMPLE_DOC.coverage,
    createdAt: 2000,
    diff: {
      added: 1,
      removed: 1,
      truncated: false,
      lines: [
        { type: 'remove', text: 'old line', oldLine: 1 },
        { type: 'add', text: 'new line', newLine: 1 },
      ],
    },
  },
];

test('ActivityBar registers recap distinctly from plan with zh-CN and en-US labels', () => {
  assert.ok(isBuiltInActivityId('recap'));
  const recapIdx = BUILT_IN_ACTIVITY_IDS.indexOf('recap');
  const planIdx = BUILT_IN_ACTIVITY_IDS.indexOf('plan');
  assert.ok(recapIdx > 0 && recapIdx !== planIdx);

  setLocale('zh-CN');
  assert.equal(translate('zh-CN', 'shell.activity.recap'), '复盘');
  const zhBar = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'recap',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: '审批收件箱',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(zhBar, /data-activity-id="recap"[^>]*aria-current="page"/);
  assert.match(zhBar, /aria-label="复盘"/);

  setLocale('en-US');
  assert.equal(translate('en-US', 'shell.activity.recap'), 'Recap');
  const enBar = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'recap',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(enBar, /aria-label="Recap"/);
});

test('recapCatalogs keeps exact zh-CN and en-US key parity', () => {
  assert.deepEqual(Object.keys(recapEn).sort(), Object.keys(recapZh).sort());
});

test('parseRecapSessionLink validates deep links and blocks unsafe schemes', () => {
  assert.deepEqual(parseRecapSessionLink('sovrel://session/codex:h-local:s-1'), {
    identityKey: 'codex:h-local:s-1',
    provider: 'codex',
    hostId: 'h-local',
    nativeId: 's-1',
    sessionId: 's-1',
  });
  assert.equal(
    parseRecapSessionLink('sovrel://session/agy:h-2:conv-9')?.sessionId,
    'agy:conv-9',
  );
  assert.equal(
    parseRecapSessionLink('sovrel://session/claude-code:h-2:cl-7')?.sessionId,
    'claude:cl-7',
  );
  assert.equal(parseRecapSessionLink('javascript:alert(1)'), null);
  assert.equal(parseRecapSessionLink('sovrel://session/bad-link'), null);
});

test('RecapMarkdown invokes onOpenSessionLink when clicking deep-link button', () => {
  const clicked: Array<{ hostId: string; sessionId: string }> = [];
  const tree = RecapMarkdown({
    source: 'See [Store Refactor](sovrel://session/codex:h-local:sess-1) and [Bad](javascript:alert(1)).',
    onOpenSessionLink: (link) => clicked.push({ hostId: link.hostId, sessionId: link.sessionId }),
    jumpTitle: (label) => `Open ${label}`,
  });

  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isValidElement(node)) return;
    const props = node.props as Record<string, unknown>;
    if (props['data-recap-session-link'] === 'codex:h-local:sess-1' && typeof props.onClick === 'function') {
      (props.onClick as () => void)();
    }
    if (props.children) walk(props.children as ReactNode);
  };
  walk(tree);
  assert.deepEqual(clicked, [{ hostId: 'h-local', sessionId: 'sess-1' }]);
});

test('RecapView renders timeline, coverage capsules, deep links, notes, revisions, and CLI Agent settings default', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(RecapView, {
      autoLoad: false,
      hosts: [{ id: 'h-local', name: 'Local Dev', kind: 'local', enabled: true, status: 'online' } as never],
      logicalProjects: [{ id: 'p-1', name: 'Sovrel' } as never],
      initialDateKey: '2026-07-01',
      initialSettings: SAMPLE_SETTINGS,
      initialDocuments: [SAMPLE_DOC],
      initialSelected: SAMPLE_DOC,
      initialRevisions: SAMPLE_REVISIONS,
      initialSettingsOpen: true,
      defaultRevisionsOpen: true,
    }),
  );

  assert.match(html, /data-recap-date-item="2026-07-01"[^>]*data-recap-date-status="partial"/);
  assert.match(html, /separate from Plan → Reviews/);
  assert.match(html, /data-recap-host-capsule="h-local"[^>]*data-recap-host-status="collected"/);
  assert.match(html, /data-recap-host-capsule="h-off"[^>]*data-recap-host-status="offline"/);
  assert.match(html, /data-recap-session-link="codex:h-local:sess-1"/);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.match(html, /Keep this personal note\./);
  assert.match(html, /data-recap-revision="2"/);
  assert.match(html, /data-recap-copy-btn="true"/);
  assert.match(html, /data-recap-download-btn="true"/);
  assert.doesNotMatch(html, /data-recap-executor-select/);
  assert.match(html, /data-recap-executor-toggle="cli-agent"[^>]*aria-pressed="true"/);
  assert.match(html, /data-recap-executor-toggle="direct-model"/);
  assert.match(html, /data-recap-scope-picker="true"/);
  assert.doesNotMatch(html, /⟦recap\./);
});
