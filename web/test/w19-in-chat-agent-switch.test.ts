import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import { ProviderSwitchMarker } from '../src/components/ProviderSwitchMarker';
import { UnifiedHandoffSegments } from '../src/components/UnifiedHandoffSegments';
import type { Turn, TurnLinkRecord, TurnLinkSegment } from '../src/lib/api';
import {
  activeWorkspaceTabId,
  bucketOfWorkspace,
  canonicalAgentTabId,
  emptyWorkspaceTabsStore,
  reduceWorkspaceTabsStore,
} from '../src/lib/workspaceTabs';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

function sampleTurn(id: string, prompt: string, reply: string): Turn {
  return {
    id,
    status: 'completed',
    startedAt: 1_700_000_001_000,
    completedAt: 1_700_000_002_000,
    durationMs: 1_000,
    error: null,
    items: [
      { id: `${id}-u`, type: 'userMessage', text: prompt, media: [], raw: null },
      { id: `${id}-a`, type: 'agentMessage', text: reply, media: [], raw: null },
    ],
  };
}

test('#205 reduceWorkspaceTabsStore rebindAgent replaces the active tab in place without duplicates', () => {
  const wks = 'host-1::C:/Projects/demo';
  let store = emptyWorkspaceTabsStore();
  store = reduceWorkspaceTabsStore(store, {
    type: 'openAgent',
    workspaceKey: wks,
    hostId: 'host-1',
    sessionId: 'codex-first',
    at: 100,
  });
  store = reduceWorkspaceTabsStore(store, {
    type: 'openAgent',
    workspaceKey: wks,
    hostId: 'host-1',
    sessionId: 'codex-old',
    at: 200,
  });
  store = reduceWorkspaceTabsStore(store, {
    type: 'openAgent',
    workspaceKey: wks,
    hostId: 'host-1',
    sessionId: 'codex-third',
    at: 300,
  });
  store = reduceWorkspaceTabsStore(store, {
    type: 'bucket',
    workspaceKey: wks,
    action: { type: 'select', id: canonicalAgentTabId('host-1', 'codex-old') },
  });

  // Rebind middle tab `codex-old` -> `agy:seg-2`: preserves order & updates activeId in place
  const rebound = reduceWorkspaceTabsStore(store, {
    type: 'rebindAgent',
    workspaceKey: wks,
    hostId: 'host-1',
    fromSessionId: 'codex-old',
    toSessionId: 'agy:seg-2',
    at: 400,
  });

  const bucket = bucketOfWorkspace(rebound, wks);
  assert.deepEqual(
    bucket.tabs.map((tab) => (tab.kind === 'agent' ? tab.sessionId : tab.id)),
    ['codex-first', 'agy:seg-2', 'codex-third'],
  );
  assert.equal(activeWorkspaceTabId(bucket), canonicalAgentTabId('host-1', 'agy:seg-2'));

  // Rebinding into an already-open tab dedupes without leaving a duplicate entry
  const deduped = reduceWorkspaceTabsStore(rebound, {
    type: 'rebindAgent',
    workspaceKey: wks,
    hostId: 'host-1',
    fromSessionId: 'agy:seg-2',
    toSessionId: 'codex-first',
    at: 500,
  });
  const dedupedBucket = bucketOfWorkspace(deduped, wks);
  assert.deepEqual(
    dedupedBucket.tabs.map((tab) => (tab.kind === 'agent' ? tab.sessionId : tab.id)),
    ['codex-first', 'codex-third'],
  );
  assert.equal(activeWorkspaceTabId(dedupedBucket), canonicalAgentTabId('host-1', 'codex-first'));
});

test('#205 ProviderSwitchMarker and UnifiedHandoffSegments render chronological markers and prior turns', () => {
  setLocale('en-US');

  const links: TurnLinkRecord[] = [
    {
      id: 'l1',
      groupId: 'grp-1',
      seq: 1,
      hostId: 'host-1',
      provider: 'codex',
      sessionId: 'codex-1',
      cwd: '/workspace/demo',
      title: 'Step 1',
      handoffSummary: null,
      createdAt: 1_700_000_000_000,
    },
    {
      id: 'l2',
      groupId: 'grp-1',
      seq: 2,
      hostId: 'host-1',
      provider: 'agy',
      sessionId: 'agy:2',
      cwd: '/workspace/demo',
      title: 'Step 2',
      handoffSummary: 'Handoff from Codex · 1 turn(s) · Continue refactoring',
      createdAt: 1_700_000_060_000,
    },
  ];

  const markerHtml = renderToStaticMarkup(
    createElement(ProviderSwitchMarker, {
      fromProvider: 'codex',
      toProvider: 'agy',
      link: links[1]!,
      carriedTurns: 12,
      defaultExpanded: true,
      onSelectSegment: () => {},
    }),
  );
  assert.match(markerHtml, /provider-switch-marker/);
  assert.match(markerHtml, /12 turns carried/);
  assert.match(markerHtml, /Continue refactoring/);
  assert.match(markerHtml, /#2/);

  const segments: TurnLinkSegment[] = [
    {
      link: links[0]!,
      turns: [sampleTurn('t-1', 'First prompt in Codex', 'Codex analysis reply')],
      active: false,
    },
    {
      link: links[1]!,
      turns: [sampleTurn('t-2', 'Second prompt in AGY', 'AGY reply')],
      active: true,
    },
  ];

  const beforeHtml = renderToStaticMarkup(
    createElement(UnifiedHandoffSegments, {
      position: 'before',
      segments,
      currentSessionId: 'agy:2',
      showActivity: false,
    }),
  );
  assert.match(beforeHtml, /First prompt in Codex/);
  assert.match(beforeHtml, /Codex analysis reply/);
  assert.match(beforeHtml, /provider-switch-marker/);
  assert.doesNotMatch(beforeHtml, /Second prompt in AGY/);

  const afterHtml = renderToStaticMarkup(
    createElement(UnifiedHandoffSegments, {
      position: 'after',
      segments,
      currentSessionId: 'agy:2',
      showActivity: false,
    }),
  );
  assert.equal(afterHtml, '');
});

test('#205 provider switch stylesheet uses semantic tokens only and i18n keys match', () => {
  const css = fs.readFileSync(
    path.join(srcRoot, 'styles/components/65-w19-provider-switch.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\brgba?\s*\(|\bhsla?\s*\(/i);

  const keys = [
    'composer.handoffAgent.switchDivider',
    'composer.handoffAgent.carriedTurns',
    'composer.handoffAgent.toggleDetails',
    'composer.handoffAgent.openSegment',
  ] as const;
  for (const key of keys) {
    assert.ok(key in enComposer, `Missing en-US key ${key}`);
    assert.ok(key in zhComposer, `Missing zh-CN key ${key}`);
  }
});
