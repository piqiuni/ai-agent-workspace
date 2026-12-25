import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { recapRollupEn, recapRollupZh } from '../src/i18n/recapRollupCatalogs';
import { DEFAULT_RECAP_SCOPE, type RecapDocumentRecord } from '../src/lib/api/recap';
import type { RollupGapReport } from '../src/lib/api/recapRollups';
import type { RecapScheduleRecord } from '../src/lib/api/recapSchedule';

Object.assign(globalThis, { React });

const {
  isoWeekKeyForDate,
  isoWeeksInYear,
  isValidPeriodKeyForKind,
  shiftPeriodKey,
} = await import('../src/views/recap/rollupPeriodUtils');
const { RecapPeriodTabsView } = await import('../src/views/recap/RecapPeriodTabs');
const { RecapDocumentPane } = await import('../src/views/recap/RecapDocumentPane');
const { RecapScheduleSection } = await import('../src/views/recap/RecapScheduleSection');
const { RecapView } = await import('../src/views/recap/RecapView');

const GAP_REPORT: RollupGapReport = {
  periodKind: 'weekly',
  periodKey: '2026-W30',
  childKind: 'daily',
  timeZone: 'UTC',
  cutoverHour: 0,
  todayDateKey: '2026-07-22',
  startDateKey: '2026-07-20',
  endDateKey: '2026-07-26',
  allChildren: ['2026-07-20', '2026-07-21', '2026-07-22', '2026-07-23', '2026-07-24', '2026-07-25', '2026-07-26'],
  presentChildren: ['2026-07-20'],
  missingChildren: ['2026-07-21', '2026-07-22', '2026-07-23', '2026-07-24', '2026-07-25', '2026-07-26'],
  elapsedMissingChildren: ['2026-07-21', '2026-07-22'],
  futureChildren: ['2026-07-23', '2026-07-24', '2026-07-25', '2026-07-26'],
};

const YEARLY_DOC: RecapDocumentRecord = {
  userId: 'u1',
  periodKind: 'yearly',
  periodKey: '2026',
  timeZone: 'UTC',
  cutoverHour: 0,
  scope: DEFAULT_RECAP_SCOPE,
  coverage: {
    windowStartIso: '2026-01-01T00:00:00.000Z',
    windowEndIso: '2027-01-01T00:00:00.000Z',
    durationHours: 8760,
    hostCoverage: [
      { hostId: 'h-local', hostName: 'Local Dev', status: 'collected', sessionCount: 42, approximateCount: 0 },
    ],
    breakdown: {
      sovrelCli: 42, directModels: 0, meetings: 0, externalSessions: 0,
      totalSessions: 42, totalItems: 42, excludedRecapSelf: 0, excludedSideChats: 0,
      excludedByFilter: 0, approximateCount: 0,
    },
    warnings: ['Missing monthly recap(s): 2026-12'],
    childPeriods: ['2026-01', '2026-02'],
    missingChildPeriods: ['2026-12'],
  },
  executor: {
    kind: 'cli-agent',
    hostId: 'h-local',
    provider: 'codex',
    model: null,
    effort: null,
    readOnly: true,
    sessionId: 'gen-2026',
  },
  generatedMarkdown: '## 2026 Yearly Summary\n\nStrong progress.',
  notesMarkdown: 'Keep annual reflection.',
  fullMarkdown: '---\nperiod: 2026\nperiodKind: yearly\n---\n\nKeep annual reflection.',
  revision: 2,
  status: 'partial',
  createdAt: 1000,
  updatedAt: 2000,
};

const SCHEDULE: RecapScheduleRecord = {
  userId: 'u1',
  enabled: false,
  cadence: 'daily',
  hour: 22,
  minute: 0,
  timeZone: 'UTC',
  catchUpMissed: true,
  nextRunAt: null,
  lastRunAt: null,
  lastPeriodKey: null,
  lastStatus: null,
  weeklyEnabled: true,
  weeklyWeekday: 1,
  weeklyHour: 9,
  weeklyMinute: 0,
  weeklyNextRunAt: Date.parse('2027-01-04T09:00:00Z'),
  weeklyLastPeriodKey: '2026-W53',
  weeklyLastStatus: 'succeeded',
  monthlyEnabled: true,
  monthlyDay: 1,
  monthlyEndOfMonth: true,
  monthlyHour: 10,
  monthlyMinute: 30,
  monthlyNextRunAt: Date.parse('2027-01-31T10:30:00Z'),
  yearlyEnabled: true,
  yearlyMonth: 1,
  yearlyDay: 1,
  yearlyHour: 9,
  yearlyMinute: 0,
  yearlyNextRunAt: Date.parse('2028-01-01T09:00:00Z'),
  updatedAt: 1000,
};

test('recapRollup zh-CN and en-US catalogs maintain exact key parity', () => {
  const zhKeys = Object.keys(recapRollupZh).sort();
  const enKeys = Object.keys(recapRollupEn).sort();
  assert.deepEqual(zhKeys, enKeys);
  for (const key of zhKeys) {
    assert.ok(recapRollupZh[key as keyof typeof recapRollupZh].trim().length > 0, `empty zh: ${key}`);
    assert.ok(recapRollupEn[key as keyof typeof recapRollupEn].trim().length > 0, `empty en: ${key}`);
  }
});

test('rollupPeriodUtils navigates ISO 53-week years, leap months, and years deterministically', () => {
  assert.equal(isoWeeksInYear(2026), 53);
  assert.equal(isoWeekKeyForDate('2027-01-01'), '2026-W53');
  assert.equal(shiftPeriodKey('weekly', '2026-W53', 1), '2027-W01');
  assert.equal(shiftPeriodKey('weekly', '2027-W01', -1), '2026-W53');
  assert.equal(shiftPeriodKey('monthly', '2024-02', 1), '2024-03');
  assert.equal(shiftPeriodKey('monthly', '2026-12', 1), '2027-01');
  assert.equal(shiftPeriodKey('yearly', '2026', 1), '2027');
  assert.equal(isValidPeriodKeyForKind('weekly', '2026-W53'), true);
  assert.equal(isValidPeriodKeyForKind('weekly', '2025-W53'), false);
  assert.equal(isValidPeriodKeyForKind('yearly', '2026'), true);
  assert.equal(isValidPeriodKeyForKind('daily', '2024-02-29'), true);
  assert.equal(isValidPeriodKeyForKind('daily', '2026-02-29'), false);
});

test('RecapPeriodTabsView renders 日 | 周 | 月 | 年 tabs and gap banner with both strategy buttons', () => {
  const tr = (key: keyof typeof recapRollupZh, vars?: Record<string, string | number>) => {
    let out: string = recapRollupZh[key];
    for (const [k, v] of Object.entries(vars ?? {})) out = out.replaceAll(`{${k}}`, String(v));
    return out;
  };
  const html = renderToStaticMarkup(
    createElement(RecapPeriodTabsView, {
      activeKind: 'weekly',
      selectedKey: '2026-W30',
      onSelectKind: () => {},
      onSelectKey: () => {},
      gapReport: GAP_REPORT,
      onGenerateWithStrategy: () => {},
      t: tr,
    }),
  );
  assert.match(html, /data-recap-period-tab="daily"[^>]*>日</);
  assert.match(html, /aria-selected="true"[^>]*data-recap-period-tab="weekly"[^>]*>周</);
  assert.match(html, /data-recap-period-tab="monthly"[^>]*>月</);
  assert.match(html, /data-recap-period-tab="yearly"[^>]*>年</);
  assert.match(html, /data-recap-gap-banner="true"/);
  assert.match(html, /2026-07-21, 2026-07-22/);
  assert.match(html, /data-recap-gap-backfill-btn="true"/);
  assert.match(html, /data-recap-gap-disclose-btn="true"/);
  assert.match(html, /先补齐缺失子周期再汇总/);
  assert.match(html, /标注缺口直接汇总/);
});

test('RecapView, RecapDocumentPane, and RecapScheduleSection support yearly rollups, discuss button, and auto-rollup toggles', () => {
  setLocale('zh-CN');
  const viewHtml = renderToStaticMarkup(
    createElement(RecapView, {
      autoLoad: false,
      initialPeriodKind: 'yearly',
      initialDateKey: '2026',
      initialDocuments: [YEARLY_DOC],
      initialSelected: YEARLY_DOC,
      initialSchedule: SCHEDULE,
      initialSettingsOpen: true,
    }),
  );
  assert.match(viewHtml, /aria-selected="true"[^>]*data-recap-period-tab="yearly"/);
  assert.match(viewHtml, /data-recap-child-sources="true"/);
  assert.match(viewHtml, /data-recap-missing-children="true"/);
  assert.match(viewHtml, /data-recap-discuss-period="yearly:2026"/);
  assert.match(viewHtml, /data-recap-schedule-weekly-enabled="true"/);
  assert.match(viewHtml, /data-recap-schedule-monthly-eom="true"/);
  assert.match(viewHtml, /data-recap-schedule-yearly-month="true"/);

  setLocale('en-US');
  const docHtml = renderToStaticMarkup(
    createElement(RecapDocumentPane, {
      document: YEARLY_DOC,
      revisions: [],
      onSaveNotes: () => {},
      onOpenSessionLink: () => {},
    }),
  );
  assert.match(docHtml, /Child sources \(2\)/);
  assert.match(docHtml, /Missing children \(1\)/);

  const schedHtml = renderToStaticMarkup(
    createElement(RecapScheduleSection, {
      schedule: SCHEDULE,
      onSave: () => {},
    }),
  );
  assert.match(schedHtml, /Auto-Rollup Schedules/);
  assert.match(schedHtml, /Last day of month/);
  assert.match(schedHtml, /2026-W53/);
});
