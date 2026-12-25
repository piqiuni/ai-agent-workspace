import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { recapEn, recapZh } from '../src/i18n/recapCatalogs';
import {
  DEFAULT_RECAP_SCOPE,
  type RecapCollectionPreview,
} from '../src/lib/api/recap';

Object.assign(globalThis, { React });
const { RecapScopePicker } = await import('../src/views/recap/RecapScopePicker');

const SAMPLE_PREVIEW: RecapCollectionPreview = {
  window: {
    dateKey: '2026-03-08',
    timeZone: 'America/New_York',
    cutoverHour: 0,
    windowStartMs: Date.parse('2026-03-08T05:00:00Z'),
    windowEndMs: Date.parse('2026-03-09T04:00:00Z'),
    windowStartIso: '2026-03-08T05:00:00.000Z',
    windowEndIso: '2026-03-09T04:00:00.000Z',
    durationHours: 23,
  },
  scope: {
    ...DEFAULT_RECAP_SCOPE,
    mode: 'sovrel_only',
  },
  breakdown: {
    sovrelCli: 2,
    directModels: 1,
    meetings: 1,
    externalSessions: 0,
    totalSessions: 3,
    totalItems: 4,
    excludedRecapSelf: 1,
    excludedSideChats: 2,
    excludedByFilter: 1,
    approximateCount: 1,
  },
  hostCoverage: [
    { hostId: 'h-local', hostName: 'Local Dev', status: 'collected', sessionCount: 2, approximateCount: 1 },
    { hostId: 'h-off', hostName: 'Laptop SSH', status: 'offline', sessionCount: 0, approximateCount: 0, reason: 'host_offline' },
    { hostId: 'h-err', hostName: 'Build Node', status: 'error', sessionCount: 0, approximateCount: 0, reason: 'provider_error' },
    { hostId: 'h-ex', hostName: 'Legacy Box', status: 'excluded', sessionCount: 0, approximateCount: 0, reason: 'host_excluded' },
  ],
  sessions: [
    {
      identityKey: 'codex:h-local:s1',
      sessionId: 's1',
      nativeId: 's1',
      hostId: 'h-local',
      hostName: 'Local Dev',
      provider: 'codex',
      backend: 'codex-rpc',
      origin: 'sovrel',
      sourceKind: 'cli',
      title: 'Refactor transcript reader',
      preview: 'Unified reader',
      cwdLabel: 'ai-agent-workspace',
      workspaceId: 'ws-1',
      updatedAt: Date.parse('2026-03-08T14:00:00Z'),
      turnCount: 4,
      totalTurnsInSession: 9,
      timestampApproximate: true,
      turns: [],
    },
  ],
  meetings: [
    {
      id: 'm1',
      title: 'Weekly Sync',
      status: 'analyzed',
      sourceKind: 'upload',
      durationMs: 120000,
      segmentCount: 12,
      createdAt: Date.parse('2026-03-08T16:00:00Z'),
      updatedAt: Date.parse('2026-03-08T16:05:00Z'),
      summaryText: 'Summary',
      transcriptExcerpt: null,
    },
  ],
  warnings: ['Laptop SSH: offline'],
};

test('recapCatalogs maintains exact zh-CN and en-US key parity', () => {
  assert.deepEqual(Object.keys(recapEn).sort(), Object.keys(recapZh).sort());
  for (const key of Object.keys(recapZh) as Array<keyof typeof recapZh>) {
    assert.ok(recapZh[key].trim().length > 0, `empty zh-CN key ${key}`);
    assert.ok(recapEn[key].trim().length > 0, `empty en-US key ${key}`);
  }
});

test('RecapScopePicker renders sovrel_only checkboxes, coverage badges, sessions, and all_hosts mode cleanly', () => {
  const baseProps = {
    scope: DEFAULT_RECAP_SCOPE,
    onScopeChange: () => {},
    dateKey: '2026-03-08',
    onDateKeyChange: () => {},
    timeZone: 'America/New_York',
    onTimeZoneChange: () => {},
    cutoverHour: 0,
    onCutoverHourChange: () => {},
    hosts: [
      { id: 'h-local', name: 'Local Dev' },
      { id: 'h-off', name: 'Laptop SSH' },
    ],
    workspaces: [{ id: 'ws-1', label: 'ai-agent-workspace' }],
    preview: SAMPLE_PREVIEW,
  };

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(createElement(RecapScopePicker, baseProps));
  assert.match(zhHtml, /data-recap-mode="sovrel_only"/);
  assert.match(zhHtml, /data-recap-mode="all_hosts"/);
  assert.match(zhHtml, /data-recap-source="sovrelCli"/);
  assert.match(zhHtml, /data-recap-source="directModels"/);
  assert.match(zhHtml, /data-recap-source="meetings"/);
  assert.match(zhHtml, /data-recap-host-status="collected"/);
  assert.match(zhHtml, /data-recap-host-status="offline"/);
  assert.match(zhHtml, /data-recap-host-status="error"/);
  assert.match(zhHtml, /data-recap-host-status="excluded"/);
  assert.match(zhHtml, /Refactor transcript reader/);
  assert.match(zhHtml, /Weekly Sync/);
  assert.match(zhHtml, /近似时间/);
  assert.match(zhHtml, /23 小时/);
  assert.doesNotMatch(zhHtml, /⟦recap\./);

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(
    createElement(RecapScopePicker, {
      ...baseProps,
      scope: { ...DEFAULT_RECAP_SCOPE, mode: 'all_hosts' },
    }),
  );
  assert.match(enHtml, /All hosts &amp; sessions/);
  assert.match(enHtml, /Collected/);
  assert.match(enHtml, /Offline/);
  assert.match(enHtml, /Approx time/);
  assert.doesNotMatch(enHtml, /data-recap-source="sovrelCli"/);
  assert.doesNotMatch(enHtml, /⟦recap\./);
});
