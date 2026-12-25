import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale, tNow } from '../src/i18n/store';
import { aggregateMentionEn, aggregateMentionZh } from '../src/i18n/aggregateMentionCatalogs';
import {
  aggregateCitationChipView,
  buildAggregateMentionCandidates,
  clearPendingChatCitationsForTest,
  consumePendingChatCitations,
  enqueueRecapCitationForChat,
  isAggregateMentionToken,
  NAVIGATE_ACTIVITY_EVENT,
  peekPendingChatCitations,
  subscribePendingChatCitations,
  type AggregateMentionCandidate,
  type AggregateMentionCitation,
} from '../src/components/composer/AggregateMentionHelpers';
import {
  areMentionsManagedByPalette,
  buildUnifiedMentionEntries,
  ComposerUnifiedMentionPalette,
} from '../src/components/composer/ComposerUnifiedMentionPalette';
import { ComposerCitationsList } from '../src/components/composer/ComposerPickers';
import { discussRecapInChat, RecapDiscussButton } from '../src/views/recap/RecapDiscussButton';
import { RecapDocumentPane } from '../src/views/recap/RecapDocumentPane';
import { DEFAULT_RECAP_SCOPE, type RecapDocumentRecord } from '../src/lib/api/recap';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

const sampleCandidates: AggregateMentionCandidate[] = [
  {
    key: 'agg:host:h-1',
    kind: 'host',
    ref: 'h-1',
    token: '@host:AlphaBox',
    label: '@host:AlphaBox',
    detail: 'local',
    hostId: 'h-1',
    hostName: 'AlphaBox',
  },
  {
    key: 'agg:date:today',
    kind: 'date',
    ref: 'today',
    token: '@today',
    label: '@today',
    detail: '2026-12-25 · Asia/Shanghai',
    periodKind: 'daily',
    periodKey: '2026-12-25',
    hasSavedRecap: true,
    timeZone: 'Asia/Shanghai',
  },
  {
    key: 'agg:recap:weekly:2026-W52',
    kind: 'recap',
    ref: 'weekly:2026-W52',
    token: '@recap:2026-W52',
    label: '@recap:2026-W52',
    detail: 'weekly · ready · #2',
    periodKind: 'weekly',
    periodKey: '2026-W52',
    status: 'ready',
    revision: 2,
  },
];

const truncatedRecapCitation: AggregateMentionCitation = {
  snapshotId: 'snap-recap-w52',
  readOnly: true,
  snapshotState: 'live',
  capturedAt: 1_766_653_200_000,
  frozenAt: null,
  identity: {
    providerId: 'direct-model',
    hostId: 'recap',
    nativeId: 'aggregate:recap:weekly:2026-W52',
  },
  identityKey: 'aggregate:v1:recap:weekly:2026-W52',
  source: {
    providerId: 'direct-model',
    hostId: 'recap',
    hostName: '@recap:2026-W52',
    nativeId: 'aggregate:recap:weekly:2026-W52',
    href: '/api/recap/documents/weekly/2026-W52',
  },
  summary: {
    title: '@recap:2026-W52',
    preview: 'Weekly summary of shipped milestones',
    workspaceId: null,
    updatedAt: 1_766_653_200_000,
    status: 'ready',
  },
  turns: [],
  items: [{ turnId: 't1', itemId: 'i1', type: 'agentMessage', text: 'Weekly summary' }],
  text: '# Recap 2026-W52\n… truncated',
  truncated: true,
  omittedItemIds: [],
  aggregate: {
    kind: 'recap',
    ref: 'weekly:2026-W52',
    token: '@recap:2026-W52',
    label: '@recap:2026-W52',
    periodKind: 'weekly',
    periodKey: '2026-W52',
    sourceKind: 'saved_recap',
  },
};

const sampleRecapDoc: RecapDocumentRecord = {
  userId: 'u-1',
  periodKind: 'weekly',
  periodKey: '2026-W52',
  timeZone: 'Asia/Shanghai',
  cutoverHour: 4,
  scope: DEFAULT_RECAP_SCOPE,
  coverage: {
    windowStartIso: '2026-12-21T00:00:00.000Z',
    windowEndIso: '2026-12-28T00:00:00.000Z',
    durationHours: 168,
    hostCoverage: [],
    breakdown: {
      sovrelCli: 1, directModels: 0, meetings: 0, externalSessions: 0,
      totalSessions: 1, totalItems: 1, excludedRecapSelf: 0, excludedSideChats: 0,
      excludedByFilter: 0, approximateCount: 0,
    },
    warnings: [],
  },
  executor: { kind: 'cli-agent', hostId: 'h-1', provider: 'codex', model: null, effort: null, readOnly: true },
  generatedMarkdown: '## Weekly Wins\n- Shipped aggregate mentions',
  notesMarkdown: 'Follow up Monday',
  fullMarkdown: '## Weekly Wins',
  revision: 2,
  status: 'ready',
  createdAt: 1000,
  updatedAt: 2000,
};

test('#575 aggregateMentionCatalogs keeps exact zh-CN and en-US parity', () => {
  assert.deepEqual(Object.keys(aggregateMentionEn).sort(), Object.keys(aggregateMentionZh).sort());
});

test('#575 aggregate mention token matching, dynamic @date synthesis, palette rendering, and truncation chips', () => {
  assert.equal(isAggregateMentionToken('@host:AlphaBox'), true);
  assert.equal(isAggregateMentionToken('@today'), true);
  assert.equal(isAggregateMentionToken('@date:2026-12-25'), true);
  assert.equal(isAggregateMentionToken('@recap:2026-W52'), true);
  assert.equal(isAggregateMentionToken('@recap:daily:2026-12-25'), true);
  assert.equal(isAggregateMentionToken('@unknown'), false);
  assert.equal(areMentionsManagedByPalette('review @today and @host:AlphaBox', new Set()), true);

  setLocale('en-US');
  const hostFiltered = buildAggregateMentionCandidates({
    query: 'host:alpha',
    remoteCandidates: sampleCandidates,
    todayDateKey: '2026-12-25',
    timeZone: 'Asia/Shanghai',
    t: tNow,
  });
  assert.deepEqual(hostFiltered.map((c) => c.token), ['@host:AlphaBox']);

  const synthesizedDate = buildAggregateMentionCandidates({
    query: 'date:2026-11-15',
    remoteCandidates: sampleCandidates,
    todayDateKey: '2026-12-25',
    timeZone: 'Asia/Shanghai',
    t: tNow,
  });
  assert.deepEqual(synthesizedDate.map((c) => c.token), ['@date:2026-11-15']);

  const paletteEntries = buildUnifiedMentionEntries({
    tab: 'aggregate',
    query: '',
    files: [],
    skills: [],
    mcpServers: [],
    sessions: [],
    aggregates: buildAggregateMentionCandidates({
      query: '',
      remoteCandidates: sampleCandidates,
      todayDateKey: '2026-12-25',
      timeZone: 'Asia/Shanghai',
      t: tNow,
    }),
    t: tNow,
  });
  const paletteHtml = renderToStaticMarkup(
    createElement(ComposerUnifiedMentionPalette, {
      tab: 'aggregate',
      items: paletteEntries,
      activeIndex: 0,
      onSelectTab: () => {},
      onChoose: () => {},
    }),
  );
  assert.match(paletteHtml, /data-mention-kind="aggregate"/);
  assert.match(paletteHtml, /data-aggregate-kind="host"/);
  assert.match(paletteHtml, /data-aggregate-kind="date"/);
  assert.match(paletteHtml, /data-aggregate-kind="recap"/);
  assert.match(paletteHtml, /@host:AlphaBox/);
  assert.match(paletteHtml, /@today/);
  assert.match(paletteHtml, /@recap:2026-W52/);
  assert.match(paletteHtml, /Aggregate/);

  const chip = aggregateCitationChipView(truncatedRecapCitation, null, tNow);
  assert.ok(chip);
  assert.equal(chip.title, '@recap:2026-W52');
  assert.equal(chip.truncated, true);
  assert.match(chip.snapshot, /Truncated/);

  const chipHtml = renderToStaticMarkup(
    createElement(ComposerCitationsList, {
      citations: [{ identityKey: truncatedRecapCitation.identityKey, hostName: null, citation: truncatedRecapCitation }],
      onRemove: () => {},
    }),
  );
  assert.match(chipHtml, /@recap:2026-W52/);
  assert.match(chipHtml, /Recap · 2026-W52/);
  assert.match(chipHtml, /truncated/);

  setLocale('zh-CN');
  const zhChipHtml = renderToStaticMarkup(
    createElement(ComposerCitationsList, {
      citations: [{ identityKey: truncatedRecapCitation.identityKey, hostName: null, citation: truncatedRecapCitation }],
      onRemove: () => {},
    }),
  );
  assert.match(zhChipHtml, /复盘引用 · 2026-W52/);
  assert.match(zhChipHtml, /已截断/);
});

test('#575 RecapDiscussButton & discussRecapInChat handoff queue + navigation + line guardrails', async () => {
  clearPendingChatCitationsForTest();
  let notified = 0;
  let navigated = 0;
  let capturedRef = '';
  const unsub = subscribePendingChatCitations(() => {
    notified += 1;
  });

  try {
    await discussRecapInChat({
      periodKind: 'weekly',
      periodKey: '2026-W52',
      timeZone: 'Asia/Shanghai',
      cutoverHour: 4,
      resolveFn: async (input) => {
        capturedRef = input.ref;
        return { citation: truncatedRecapCitation };
      },
      onNavigate: () => {
        navigated += 1;
      },
    });
    assert.equal(capturedRef, 'weekly:2026-W52');
    assert.equal(notified, 1);
    assert.equal(navigated, 1);
    assert.equal(peekPendingChatCitations().length, 1);

    // Deduplicates repeated enqueue of the same recap identityKey.
    enqueueRecapCitationForChat(truncatedRecapCitation);
    assert.equal(peekPendingChatCitations().length, 1);

    const consumed = consumePendingChatCitations();
    assert.equal(consumed.length, 1);
    assert.equal(consumed[0]?.identityKey, truncatedRecapCitation.identityKey);
    assert.equal(consumePendingChatCitations().length, 0);
  } finally {
    unsub();
    clearPendingChatCitationsForTest();
  }

  setLocale('zh-CN');
  const btnHtml = renderToStaticMarkup(
    createElement(RecapDiscussButton, { periodKind: 'yearly', periodKey: '2026' }),
  );
  assert.match(btnHtml, /data-recap-discuss-btn="true"/);
  assert.match(btnHtml, /data-recap-discuss-period="yearly:2026"/);
  assert.match(btnHtml, /在对话中 @ 此复盘继续聊/);

  setLocale('en-US');
  const paneHtml = renderToStaticMarkup(
    createElement(RecapDocumentPane, {
      document: sampleRecapDoc,
      revisions: [],
      onSaveNotes: () => {},
      onOpenSessionLink: () => {},
    }),
  );
  assert.match(paneHtml, /data-recap-discuss-btn="true"/);
  assert.match(paneHtml, /Discuss in Chat \(@ recap\)/);

  // Guardrails: ActivityCanvasHost listens for NAVIGATE_ACTIVITY_EVENT and Composer stays <= 650 lines.
  const hostSrc = fs.readFileSync(path.join(srcRoot, 'views/shell/ActivityCanvasHost.tsx'), 'utf8');
  assert.match(hostSrc, /NAVIGATE_ACTIVITY_EVENT/);
  assert.equal(NAVIGATE_ACTIVITY_EVENT, 'sovrel:navigate-activity');

  const composerLines = fs.readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8').split(/\r?\n/).length;
  const pickersLines = fs.readFileSync(path.join(srcRoot, 'components/composer/ComposerPickers.tsx'), 'utf8').split(/\r?\n/).length;
  assert.ok(composerLines <= 650, `Composer.tsx must stay <= 650 lines (got ${composerLines})`);
  assert.ok(pickersLines <= 800, `ComposerPickers.tsx must stay <= 800 lines (got ${pickersLines})`);
});
