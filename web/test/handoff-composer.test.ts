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
import { Composer } from '../src/components/Composer';
import { DraftSessionView } from '../src/components/DraftSessionView';
import {
  HandoffNoticeBanner,
  HandoffProviderSelector,
  TurnLinkChainBar,
} from '../src/components/HandoffProviderBar';
import { buildInsertMentionText } from '../src/components/composer/DraftComposerExtras';
import type { CrossAgentHandoffResponse, Host, SessionSummary, TurnLinkRecord } from '../src/lib/api';
import type { DraftSessionState } from '../src/lib/draftSession';
import {
  activeWorkspaceTabId,
  bucketOfWorkspace,
  canonicalAgentTabId,
  emptyWorkspaceTabsStore,
  reduceWorkspaceTabsStore,
  resolveWorkspaceKeyForSession,
  workspaceTabValidityMap,
} from '../src/lib/workspaceTabs';
import {
  buildHandoffTargetSummary,
  inferSessionProvider,
  upsertSessionInHostMap,
} from '../src/views/console/useConsoleSelection';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

const sampleHost: Host = {
  id: 'host-local',
  name: 'Local Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: '0.172.0',
  providers: ['codex', 'agy', 'claude-code'],
};

function sampleDraft(overrides: Partial<DraftSessionState> = {}): DraftSessionState {
  return {
    id: 'draft-1',
    hostId: 'host-local',
    workspaceId: 'ws-1',
    cwd: '/workspace/demo',
    workspaceKey: 'host-local:/workspace/demo',
    provider: 'codex',
    model: '',
    effort: '',
    agyMode: '',
    permission: 'default',
    initialText: '',
    lockWorkspace: false,
    sourceLabel: null,
    ...overrides,
  };
}

test('HandoffProviderSelector, HandoffNoticeBanner, and TurnLinkChainBar render expected markup across locales', () => {
  setLocale('zh-CN');

  const selectorHtml = renderToStaticMarkup(
    createElement(HandoffProviderSelector, {
      currentProvider: 'codex',
      targetProvider: 'agy',
      defaultOpen: true,
      onSelectTarget: () => {},
    }),
  );
  assert.match(selectorHtml, /composer-chip--provider/);
  assert.match(selectorHtml, /is-handoff-armed/);
  assert.match(selectorHtml, /data-testid="handoff-provider-trigger"/);
  assert.match(selectorHtml, /data-testid="handoff-provider-menu"/);
  assert.match(selectorHtml, /data-handoff-option="codex"/);
  assert.match(selectorHtml, /data-handoff-option="agy"[^>]*data-handoff-active="true"/);
  assert.match(selectorHtml, /data-handoff-option="claude-code"/);

  const sameBannerHtml = renderToStaticMarkup(
    createElement(HandoffNoticeBanner, {
      currentProvider: 'codex',
      targetProvider: 'codex',
      onReset: () => {},
    }),
  );
  assert.equal(sameBannerHtml, '');

  const armedBannerZh = renderToStaticMarkup(
    createElement(HandoffNoticeBanner, {
      currentProvider: 'codex',
      targetProvider: 'agy',
      onReset: () => {},
    }),
  );
  assert.match(armedBannerZh, /data-testid="handoff-notice-banner"/);
  assert.match(armedBannerZh, /Git 变更摘要/);
  assert.match(armedBannerZh, /AGY/);
  assert.match(armedBannerZh, /完结自动释放锁/);

  setLocale('en-US');
  const armedBannerEn = renderToStaticMarkup(
    createElement(HandoffNoticeBanner, {
      currentProvider: 'codex',
      targetProvider: 'claude-code',
      onReset: () => {},
    }),
  );
  assert.match(armedBannerEn, /Git diff summary/);
  assert.match(armedBannerEn, /Claude/);

  const singleLinkHtml = renderToStaticMarkup(
    createElement(TurnLinkChainBar, {
      links: [
        {
          id: 'tl-1',
          groupId: 'grp-1',
          seq: 1,
          hostId: 'host-local',
          provider: 'codex',
          sessionId: 'codex-1',
          cwd: '/workspace/demo',
          title: 'Start',
          handoffSummary: null,
          createdAt: 1,
        },
      ],
      currentSessionId: 'codex-1',
      onSelectLink: () => {},
    }),
  );
  assert.equal(singleLinkHtml, '');

  const chainLinks: TurnLinkRecord[] = [
    {
      id: 'tl-1',
      groupId: 'grp-1',
      seq: 1,
      hostId: 'host-local',
      provider: 'codex',
      sessionId: 'codex-1',
      cwd: '/workspace/demo',
      title: 'Step 1',
      handoffSummary: null,
      createdAt: 1,
    },
    {
      id: 'tl-2',
      groupId: 'grp-1',
      seq: 2,
      hostId: 'host-local',
      provider: 'agy',
      sessionId: 'agy:conv-2',
      cwd: '/workspace/demo',
      title: 'Step 2',
      handoffSummary: 'Handoff from Codex',
      createdAt: 2,
    },
    {
      id: 'tl-3',
      groupId: 'grp-1',
      seq: 3,
      hostId: 'host-local',
      provider: 'claude-code',
      sessionId: 'claude:33333333-3333-4333-8333-333333333333',
      cwd: '/workspace/demo',
      title: 'Step 3',
      handoffSummary: 'Handoff from AGY',
      createdAt: 3,
    },
  ];
  const chainHtml = renderToStaticMarkup(
    createElement(TurnLinkChainBar, {
      links: chainLinks,
      currentSessionId: 'agy:conv-2',
      onSelectLink: () => {},
    }),
  );
  assert.match(chainHtml, /data-testid="turn-link-chain"/);
  assert.match(chainHtml, /data-turn-link-session="codex-1"/);
  assert.match(chainHtml, /aria-current="step"[^>]*data-turn-link-session="agy:conv-2"/);
  assert.match(chainHtml, /data-turn-link-provider="claude-code"/);
});

test('Composer integrates per-turn Agent handoff selector while staying <= 650 lines', () => {
  setLocale('en-US');
  const composerLines = fs
    .readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8')
    .split(/\r?\n/).length;
  assert.ok(composerLines <= 650, `Composer.tsx must stay <= 650 lines (got ${composerLines})`);

  const html = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-local',
      sessionId: 'codex-1',
      running: false,
      activeTurnId: null,
      provider: 'codex',
      cwd: '/workspace/demo',
    }),
  );
  assert.match(html, /data-testid="handoff-provider-selector"/);
  assert.match(html, /data-testid="handoff-provider-trigger"/);
  assert.match(html, /composer-chip--provider/);
  assert.match(html, /aria-controls="composer-handoff-provider-menu"/);
});

test('DraftSessionView exposes unified composer tools, stays <= 650 lines, and preserves AGY/Claude options', () => {
  setLocale('en-US');
  const draftLines = fs
    .readFileSync(path.join(srcRoot, 'components/DraftSessionView.tsx'), 'utf8')
    .split(/\r?\n/).length;
  assert.ok(draftLines <= 650, `DraftSessionView.tsx must stay <= 650 lines (got ${draftLines})`);

  const codexDraftHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: sampleDraft({ provider: 'codex' }),
      hosts: [sampleHost],
      workspaces: [],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(codexDraftHtml, /data-testid="draft-composer-tools"/);
  assert.match(codexDraftHtml, /data-testid="draft-attach-trigger"/);
  assert.match(codexDraftHtml, /data-testid="draft-mention-trigger"/);
  assert.match(codexDraftHtml, /data-testid="composer-templates-trigger"/);

  const agyDraftHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: sampleDraft({ provider: 'agy' }),
      hosts: [sampleHost],
      workspaces: [],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(agyDraftHtml, /data-testid="draft-composer-options"[^>]*data-draft-provider="agy"/);
  assert.match(agyDraftHtml, /aria-controls="draft-agy-mode-menu"/);

  const claudeDraftHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: sampleDraft({ provider: 'claude-code' }),
      hosts: [sampleHost],
      workspaces: [],
      claudeResumeMode: 'turn-resume',
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(
    claudeDraftHtml,
    /data-testid="draft-composer-options"[^>]*data-draft-provider="claude-code"/,
  );

  // Mention insertion helper
  assert.equal(buildInsertMentionText('', 'src/App.tsx'), '@src/App.tsx ');
  assert.equal(buildInsertMentionText('Check', '@server/src/index.ts'), 'Check @server/src/index.ts ');
  assert.equal(buildInsertMentionText('Inspect file now', 'README.md', 7), 'Inspect @README.md  file now');
});

test('52-handoff-composer.css uses semantic theme tokens only and has zero static color transitions', () => {
  const css = fs.readFileSync(
    path.join(srcRoot, 'styles/components/52-handoff-composer.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'no hex color literals allowed');
  assert.doesNotMatch(css, /\brgba?\s*\(/i, 'no rgb/rgba literals allowed');
  assert.doesNotMatch(css, /\bhsla?\s*\(/i, 'no hsl/hsla literals allowed');
  assert.doesNotMatch(css, /\btransition\s*:/i, 'no static color/background transitions allowed');
});

test('handoffAgent and draftExtras i18n keys match across zh-CN and en-US', () => {
  const enKeys = Object.keys(enComposer).filter(
    (k) => k.startsWith('composer.handoffAgent.') || k.startsWith('composer.draftExtras.'),
  ).sort();
  const zhKeys = Object.keys(zhComposer).filter(
    (k) => k.startsWith('composer.handoffAgent.') || k.startsWith('composer.draftExtras.'),
  ).sort();
  assert.deepEqual(zhKeys, enKeys);
  assert.ok(enKeys.length >= 16);
});

test('Issue #165/#11 handoff upserts newly created Codex target session so workspace tab stays live and never falls back to unrelated Codex tab', () => {
  const cwd = '/workspace/demo';
  const hostId = sampleHost.id;
  const workspaceKey = resolveWorkspaceKeyForSession(hostId, cwd, []);

  // Existing sessions in this workspace: an unrelated older Codex thread + current AGY thread.
  const unrelatedCodex: SessionSummary = {
    id: 'codex-unrelated-old',
    hostId,
    provider: 'codex',
    nativeId: 'codex-unrelated-old',
    title: 'Old unrelated Codex session',
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: null,
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'native-external',
    status: 'idle',
    updatedAt: 1000,
    createdAt: 1000,
    archived: false,
  };
  const currentAgy: SessionSummary = {
    id: 'agy:conv-current',
    hostId,
    provider: 'agy',
    nativeId: 'conv-current',
    title: 'Current AGY session',
    cwd,
    nativeProjectId: null,
    projectId: null,
    source: 'agy-local',
    model: null,
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'native-external',
    status: 'idle',
    updatedAt: 2000,
    createdAt: 2000,
    archived: false,
  };

  const initialSessions = new Map<string, SessionSummary[]>([
    [hostId, [currentAgy, unrelatedCodex]],
  ]);

  // Open both tabs in the same workspace, with AGY active.
  let tabStore = reduceWorkspaceTabsStore(emptyWorkspaceTabsStore(), {
    type: 'openAgent',
    workspaceKey,
    hostId,
    sessionId: unrelatedCodex.id,
    at: 1000,
  });
  tabStore = reduceWorkspaceTabsStore(tabStore, {
    type: 'openAgent',
    workspaceKey,
    hostId,
    sessionId: currentAgy.id,
    at: 2000,
  });

  // Handoff creates a brand-new Codex thread not yet in the session index.
  const handoffResult: CrossAgentHandoffResponse = {
    ok: true,
    groupId: 'tlg-new',
    targetSessionId: 'codex-brand-new-99',
    targetProvider: 'codex',
    reused: false,
    handedOff: true,
    turnId: 'turn-1',
    cwd,
    title: 'Handoff target Codex session',
    links: [
      {
        id: 'tl-1',
        groupId: 'tlg-new',
        seq: 1,
        hostId,
        provider: 'agy',
        sessionId: currentAgy.id,
        cwd,
        title: currentAgy.title,
        handoffSummary: null,
        createdAt: 2000,
      },
      {
        id: 'tl-2',
        groupId: 'tlg-new',
        seq: 2,
        hostId,
        provider: 'codex',
        sessionId: 'codex-brand-new-99',
        cwd,
        title: 'Handoff target Codex session',
        handoffSummary: 'Handoff from AGY',
        createdAt: 3000,
      },
    ],
  };

  // Upsert the handoff target into sessionsByHost & open its tab in the resolved workspace.
  const summary = buildHandoffTargetSummary(hostId, handoffResult, null, cwd, 3000);
  const updatedSessions = upsertSessionInHostMap(initialSessions, hostId, summary);
  const targetWorkspaceKey = resolveWorkspaceKeyForSession(hostId, summary.cwd, []);
  assert.equal(targetWorkspaceKey, workspaceKey);

  tabStore = reduceWorkspaceTabsStore(tabStore, {
    type: 'openAgent',
    workspaceKey: targetWorkspaceKey,
    hostId,
    sessionId: handoffResult.targetSessionId,
    at: 3000,
  });

  const bucket = bucketOfWorkspace(tabStore, tabStore.activeWorkspaceKey);
  const validity = workspaceTabValidityMap(bucket.tabs, {
    hosts: [sampleHost],
    sessions: updatedSessions,
  });
  const expectedTabId = canonicalAgentTabId(hostId, 'codex-brand-new-99');
  assert.equal(validity[expectedTabId], 'live');
  assert.equal(activeWorkspaceTabId(bucket, validity), expectedTabId);
  assert.equal(inferSessionProvider('claude:abc'), 'claude-code');
  assert.equal(inferSessionProvider('agy:xyz'), 'agy');
  assert.equal(inferSessionProvider('codex-brand-new-99'), 'codex');
});
