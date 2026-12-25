import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { translate, setLocale } from '../src/i18n/store';
import { recapScheduleEn, recapScheduleZh } from '../src/i18n/recapScheduleCatalogs';
import { DEFAULT_RECAP_SCOPE, type RecapSettings } from '../src/lib/api/recap';
import type { BackfillCandidate, RecapScheduleRecord } from '../src/lib/api/recapSchedule';

Object.assign(globalThis, { React });

const { RecapScheduleSection } = await import('../src/views/recap/RecapScheduleSection');
const { RecapBackfillBanner, RecapBackfillBannerView } = await import('../src/views/recap/RecapBackfillBanner');
const { RecapView } = await import('../src/views/recap/RecapView');

const ENABLED_SCHEDULE: RecapScheduleRecord = {
  userId: 'u1',
  enabled: true,
  cadence: 'weekdays',
  hour: 22,
  minute: 30,
  timeZone: 'Asia/Shanghai',
  catchUpMissed: true,
  nextRunAt: Date.parse('2026-07-20T14:30:00Z'),
  lastRunAt: Date.parse('2026-07-17T14:30:00Z'),
  lastPeriodKey: '2026-07-17',
  lastStatus: 'unknown',
  updatedAt: Date.parse('2026-07-18T00:00:00Z'),
};

const PAUSED_SCHEDULE: RecapScheduleRecord = {
  ...ENABLED_SCHEDULE,
  enabled: false,
  nextRunAt: null,
  lastPeriodKey: null,
  lastStatus: null,
};

const CANDIDATES: BackfillCandidate[] = [
  {
    periodKind: 'daily',
    periodKey: '2026-07-20',
    documentRevision: 2,
    documentStatus: 'partial',
    missingHosts: [
      { hostId: 'h-studio', hostName: 'Studio SSH', previousStatus: 'offline', reason: 'host_offline' },
      { hostId: 'h-gpu', hostName: 'GPU Box', previousStatus: 'error', reason: 'provider_error' },
    ],
    recoveredHosts: [
      { hostId: 'h-studio', hostName: 'Studio SSH', previousStatus: 'offline', reason: 'host_offline' },
    ],
    updatedAt: 1000,
  },
  {
    periodKind: 'daily',
    periodKey: '2026-07-19',
    documentRevision: 1,
    documentStatus: 'partial',
    missingHosts: [
      { hostId: 'h-studio', hostName: 'Studio SSH', previousStatus: 'offline' },
    ],
    recoveredHosts: [
      { hostId: 'h-studio', hostName: 'Studio SSH', previousStatus: 'offline' },
    ],
    updatedAt: 900,
  },
];

const BASE_SETTINGS: RecapSettings = {
  scope: DEFAULT_RECAP_SCOPE,
  timeZone: 'Asia/Shanghai',
  cutoverHour: 0,
  executorKind: 'cli-agent',
  cliHostId: 'h-local',
  cliProvider: 'codex',
  cliModel: null,
  cliEffort: null,
  promptTemplate: 'Summarize day',
  timeoutMs: 120_000,
};

test('recapScheduleCatalogs maintains exact zh-CN and en-US key parity', () => {
  assert.deepEqual(Object.keys(recapScheduleEn).sort(), Object.keys(recapScheduleZh).sort());
});

test('RecapScheduleSection renders enabled weekdays config, catch-up, nextRunAt, unknown status, and paused state', () => {
  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(RecapScheduleSection, {
      schedule: ENABLED_SCHEDULE,
      onSave: () => {},
    }),
  );
  assert.match(enHtml, /data-recap-schedule-status="enabled"/);
  assert.match(enHtml, /<option value="weekdays" selected="">Weekdays \(Mon–Fri\)<\/option>/);
  assert.match(enHtml, /data-recap-schedule-catchup="true"[^>]*checked=""/);
  assert.match(enHtml, /22:30 \(Asia\/Shanghai\)/);
  assert.match(enHtml, /Unknown \(no auto-replay\)/);
  assert.doesNotMatch(enHtml, /⟦recap\./);

  setLocale('zh-CN');
  const zhPaused = renderToStaticMarkup(
    createElement(RecapScheduleSection, {
      schedule: PAUSED_SCHEDULE,
      onSave: () => {},
    }),
  );
  assert.match(zhPaused, /data-recap-schedule-status="paused"/);
  assert.match(zhPaused, /定时复盘已暂停/);
  assert.doesNotMatch(zhPaused, /⟦recap\./);
});

test('RecapBackfillBanner renders candidate details, extra count, running state, and invokes onBackfill', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(RecapBackfillBanner, {
      candidates: CANDIDATES,
      selectedDateKey: '2026-07-20',
      onBackfill: () => {},
    }),
  );
  assert.match(html, /data-recap-backfill-banner="true"/);
  assert.match(html, /Studio SSH/);
  assert.match(html, /1 Host\(s\) remain offline/);
  assert.match(html, /1 more partial recap\(s\) can be backfilled/);
  assert.match(html, /Backfill &amp; Refresh/);
  assert.doesNotMatch(html, /⟦recap\./);

  const runningHtml = renderToStaticMarkup(
    createElement(RecapBackfillBanner, {
      candidates: CANDIDATES,
      selectedDateKey: '2026-07-20',
      backfillingKey: 'daily:2026-07-20',
      onBackfill: () => {},
    }),
  );
  assert.match(runningHtml, /disabled=""/);
  assert.match(runningHtml, /Backfilling…/);

  const emptyHtml = renderToStaticMarkup(
    createElement(RecapBackfillBanner, { candidates: [], onBackfill: () => {} }),
  );
  assert.equal(emptyHtml, '');

  const clicked: string[] = [];
  const tree = RecapBackfillBannerView({
    candidates: CANDIDATES,
    selectedDateKey: '2026-07-20',
    onBackfill: (candidate) => {
      clicked.push(`${candidate.periodKind}:${candidate.periodKey}`);
    },
    t: (key, vars) => translate('en-US', key as Parameters<typeof translate>[1], vars),
  });
  const walk = (node: ReactNode): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isValidElement(node)) return;
    const props = node.props as Record<string, unknown>;
    if (props['data-recap-backfill-btn'] === 'true' && typeof props.onClick === 'function') {
      (props.onClick as () => void)();
    }
    if (props.children) walk(props.children as ReactNode);
  };
  walk(tree);
  assert.deepEqual(clicked, ['daily:2026-07-20']);
});

test('RecapView integrates backfill banner and schedule section in zh-CN and en-US', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(RecapView, {
      autoLoad: false,
      initialDateKey: '2026-07-20',
      initialSettings: BASE_SETTINGS,
      initialSettingsOpen: true,
      initialSchedule: ENABLED_SCHEDULE,
      initialBackfillCandidates: CANDIDATES,
    }),
  );
  assert.match(html, /data-recap-backfill-banner="true"/);
  assert.match(html, /增量补采并刷新/);
  assert.match(html, /data-recap-schedule-section="true"/);
  assert.match(html, /每日自动定时复盘/);
  assert.match(html, /data-recap-schedule-next-run="true"/);
  assert.doesNotMatch(html, /⟦recap\./);
});
