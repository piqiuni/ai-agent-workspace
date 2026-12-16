import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, tNow } from '../src/i18n/store';
import {
  api,
  ApiError,
  type Host,
  type SessionSummary,
  type Workspace,
} from '../src/lib/api';
import type { KeyValueStore } from '../src/lib/desktop';
import {
  loadClaudeResumeMode,
  saveClaudeResumeMode,
  syncClaudeResumeModeFromServer,
  updateClaudeResumeMode,
} from '../src/lib/claudeMode';
import {
  resolveDraftSession,
  submitDraftSession,
  type PendingCreatedDraftSession,
} from '../src/lib/draftSession';
import {
  createExternalBusyNotice,
  reconcileExternalBusyNotice,
} from '../src/lib/readonlySession';
import {
  isSessionActivelyRunning,
  isStaticReadonlySession,
  resolveSessionMark,
} from '../src/lib/sessionStatus';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { mergeStreamSessionSummary } from '../src/views/console/useSessionStream';
import { resolveSessionArchiveIdentity } from '../src/views/console/useSessionArchiveToggle';
import { applySessionRenameResult } from '../src/views/console/useSessionMetaActions';
import { buildWorkspaceTabBarContextMenu } from '../src/views/workspace/workspaceTabMenu';

Object.assign(globalThis, { React });
setLocale('en-US');

const { ArtifactPanel } = await import('../src/components/ArtifactPanel');
const { Composer } = await import('../src/components/Composer');
const { DraftSessionView, providerCanSend } = await import(
  '../src/components/DraftSessionView'
);
const { TerminalPanel } = await import('../src/components/TerminalPanel');
const {
  PROGRAMMATIC_SCROLL_SUPPRESS_MS,
  shouldAutoLoadOlder,
} = await import('../src/components/Transcript');
const { ExternalBusyFooter } = await import(
  '../src/views/console/ReadonlySessionFooter'
);
const { ClaudeModeSettingsCard } = await import(
  '../src/views/settings/ClaudeModeSettingsCard'
);
const { WorkspaceSessionTabBar } = await import(
  '../src/views/workspace/WorkspaceSessionTabBar'
);
const { buildWorkspaceModeSlots } = await import(
  '../src/views/workspace/workspaceModeSlots'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(here, '../src');
const stylesDir = path.resolve(here, '../src/styles');

function makeStorage(): KeyValueStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function makeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: 'host-local',
    name: 'This computer',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1000,
    error: null,
    serverVersion: '0.1.60',
    providers: ['codex', 'agy', 'claude-code'],
    ...overrides,
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    title: `Session ${id}`,
    cwd: 'C:/Projects/demo',
    nativeProjectId: null,
    projectId: null,
    source: null,
    updatedAt: 1_700_000_000_000,
    createdAt: 1_699_999_000_000,
    status: 'idle',
    model: null,
    reasoningEffort: null,
    preview: 'Initial preview message',
    liveOwner: null,
    ownership: 'unknown',
    ...overrides,
  };
}

const sampleWorkspace: Workspace = {
  id: 'ws-demo',
  projectId: 'proj-demo',
  hostId: 'host-local',
  cwd: 'C:/Projects/demo',
  branch: 'main',
  kind: 'checkout',
  parentWorkspaceId: null,
  verification: { state: 'verified', checkedAt: 1000, detail: null },
};

test('Item 1 [P0]: 409 externalBusyNotice survives stale idle first frame and clears only after active->idle or manual recheck', () => {
  const idleSession = makeSession('agy:conv-1', {
    provider: 'agy',
    source: 'agy-local',
    status: 'idle',
    liveOwner: null,
    externalBusy: false,
  });

  // First frame right after 409: session summary is still stale idle -> MUST NOT clear!
  let notice = createExternalBusyNotice('agy:conv-1', 'Busy in external terminal', idleSession);
  assert.equal(notice.observedActive, false);
  const afterStaleIdle = reconcileExternalBusyNotice(notice, idleSession);
  assert.ok(afterStaleIdle, 'externalBusyNotice must remain visible on first stale-idle frame');
  assert.equal(afterStaleIdle?.observedActive, false);

  // SSE reports external running -> observedActive flips to true
  const busySession = makeSession('agy:conv-1', {
    provider: 'agy',
    source: 'agy-local',
    status: 'running',
    liveOwner: 'external',
    externalBusy: true,
    externalActivity: {
      source: 'agy-transcript',
      observedAt: Date.now() - 500,
      expiresAt: Date.now() + 9_500,
    },
  });
  notice = reconcileExternalBusyNotice(afterStaleIdle, busySession)!;
  assert.ok(notice);
  assert.equal(notice.observedActive, true);

  // External process genuinely finishes and transitions back to idle -> clears automatically
  const clearedAfterFinish = reconcileExternalBusyNotice(notice, idleSession);
  assert.equal(clearedAfterFinish, null);

  // Manual recheck confirming idle clears even when external running was never observed
  const freshNotice = createExternalBusyNotice('agy:conv-1', 'Busy externally', idleSession);
  assert.equal(
    reconcileExternalBusyNotice(freshNotice, idleSession, { confirmedIdle: true }),
    null,
  );

  // Switching to another session clears the notice
  assert.equal(
    reconcileExternalBusyNotice(freshNotice, makeSession('agy:conv-2')),
    null,
  );

  // ExternalBusyFooter renders manual recheck button when onRecheck is provided
  const store = new TranscriptStore();
  const html = renderToStaticMarkup(
    createElement(ExternalBusyFooter, {
      session: busySession,
      structure: [],
      store,
      notice: 'Busy in external terminal',
      onRecheck: () => {},
    }),
  );
  assert.match(html, /data-testid="external-busy-recheck"/);
  assert.match(html, /Busy in external terminal/);
});

test('Item 2 [P0]: Workspace Chat mode exposes draft tab and clears draft on tab/workspace/session switch', () => {
  const consoleSource = fs.readFileSync(
    path.join(srcDir, 'views/ConsoleView.tsx'),
    'utf8',
  );
  assert.match(consoleSource, /tabItems:\s*visibleTabItems/);
  assert.match(consoleSource, /activeTabId:\s*effectiveActiveTabId/);
  assert.match(consoleSource, /onSelectTab:\s*handleSelectTab/);
  assert.match(
    consoleSource,
    /onSelectWorkspace:\s*\(node\)\s*=>\s*\{\s*draft\.clearDraftSession\(\);\s*workspaceMode\.selectWorkspace\(node\);/,
  );
  assert.match(
    consoleSource,
    /onSelectWorkspaceSession:\s*\(hostId,\s*sessionId\)\s*=>\s*\{\s*draft\.clearDraftSession\(\);\s*workspaceMode\.openSession\(hostId,\s*sessionId\);/,
  );

  // Verify buildWorkspaceModeSlots renders the draft tab as active when passed visibleTabItems + effectiveActiveTabId
  const slots = buildWorkspaceModeSlots({
    railProps: {
      user: { id: 'u1', username: 'dev', role: 'admin' },
      hosts: [makeHost()],
      sessionsByHost: new Map(),
      projectsByHost: new Map(),
      logicalProjects: [],
      workspaces: [sampleWorkspace],
      archivedView: false,
      loadingSessions: false,
      hostFilter: 'all',
      providerFilter: 'all',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      searchInputRef: { current: null },
      selectedSessionId: null,
      selectedHostId: 'host-local',
      selectedWorkspaceKey: 'host-local::c:/projects/demo',
      unread: new Set(),
      runningStarts: new Map(),
      approvalCounts: new Map(),
      indexWarning: null,
      onSearch: () => {},
      onRetrySessions: () => {},
      onArchivedView: () => {},
      onHostFilter: () => {},
      onProviderFilter: () => {},
      onStatusFilter: () => {},
      onProjectFilter: () => {},
      onSelectSession: () => {},
      onSelectWorkspace: () => {},
      onToggleArchive: () => {},
      onNewSession: () => {},
      onOpenWorkspace: () => {},
      onAddHost: () => {},
      onEditHost: () => {},
      onOpenSettings: () => {},
      onImportProjects: () => {},
    },
    activeWorkspaceName: 'demo',
    activeWorkspaceKey: 'host-local::c:/projects/demo',
    openTabCounts: new Map(),
    tabItems: [
      {
        id: 'agent:host-local:s1',
        kind: 'agent',
        title: 'Existing chat',
        running: false,
        approval: false,
        dormant: false,
        hostId: 'host-local',
        session: makeSession('s1', { provider: 'codex' }),
      },
      {
        id: 'draft:new-1',
        kind: 'agent',
        title: 'New chat',
        running: false,
        approval: false,
        dormant: false,
      },
    ],
    activeTabId: 'draft:new-1',
    compactHeader: false,
    workspaceSessions: [],
    archivedSessions: [],
    loadingArchived: false,
    openSessionKeys: new Set(),
    activeSessionKey: null,
    secondaryTabId: null,
    onSelectWorkspace: () => {},
    onSelectTab: () => {},
    onCloseTab: () => {},
    onCloseOtherTabs: () => {},
    onSelectWorkspaceSession: () => {},
    onNewSession: () => {},
    onOpenTerminal: () => {},
    onOpenServices: () => {},
    onLoadArchived: () => {},
    onCloseDrawer: () => {},
  });
  const tabBarHtml = renderToStaticMarkup(createElement('div', null, slots.tabBar));
  assert.match(tabBarHtml, /data-tab-id="draft:new-1"/);
  assert.match(tabBarHtml, /is-active"[^>]*data-tab-kind="agent"[^>]*data-tab-id="draft:new-1"/);
});

test('Item 3 [P0]: Hub-owned local AGY sessions are exempt from static readonly degradation', () => {
  const hubRunningAgy = makeSession('agy:local-1', {
    provider: 'agy',
    source: 'agy-local',
    status: 'running',
    liveOwner: 'hub',
    ownership: 'linked-readonly',
  });
  assert.equal(isStaticReadonlySession(hubRunningAgy), false);
  assert.equal(isSessionActivelyRunning(hubRunningAgy), true);
  assert.equal(resolveSessionMark(hubRunningAgy), 'running');

  const hubOwnedAgy = makeSession('agy:local-2', {
    provider: 'agy',
    source: 'agy-local',
    status: 'running',
    liveOwner: null,
    ownership: 'hub-owned',
  });
  assert.equal(isStaticReadonlySession(hubOwnedAgy), false);
  assert.equal(isSessionActivelyRunning(hubOwnedAgy), true);
  assert.equal(resolveSessionMark(hubOwnedAgy), 'running');

  const staticIdleAgy = makeSession('agy:local-3', {
    provider: 'agy',
    source: 'agy-local',
    status: 'idle',
    lastTurnStatus: 'inProgress',
    liveOwner: null,
    ownership: 'linked-readonly',
  });
  assert.equal(isStaticReadonlySession(staticIdleAgy), true);
  assert.equal(isSessionActivelyRunning(staticIdleAgy), false);
  assert.equal(resolveSessionMark(staticIdleAgy), 'done');
});

test('Item 4 [P1]: WorkspaceSessionTabBar eliminates ghost spinner, unifies AgentProviderBadge, and wires full session context menu', () => {
  const staleIdle = makeSession('s-stale', {
    provider: 'codex',
    status: 'idle',
    lastTurnStatus: 'inProgress',
  });
  const activeAgy = makeSession('agy:s-run', {
    provider: 'agy',
    status: 'running',
    liveOwner: 'hub',
    ownership: 'hub-owned',
  });
  const claudeSess = makeSession('claude:s-cl', {
    provider: 'claude-code',
    status: 'idle',
  });
  const paseoSess = makeSession('paseo:s-pa', {
    provider: 'codex',
    source: 'paseo',
    status: 'running',
    ownership: 'linked-readonly',
  });

  const historyItems = [
    { hostId: 'h1', hostName: 'Local', session: staleIdle },
    { hostId: 'h1', hostName: 'Local', session: activeAgy },
    { hostId: 'h1', hostName: 'Local', session: claudeSess },
    { hostId: 'h1', hostName: 'Local', session: paseoSess },
  ];

  const html = renderToStaticMarkup(
    createElement(WorkspaceSessionTabBar, {
      workspaceName: 'Demo',
      workspaceKey: 'h1::c:/projects/demo',
      items: [
        {
          id: 'agent:h1:agy:s-run',
          kind: 'agent',
          title: 'Active AGY',
          running: true,
          approval: false,
          dormant: false,
          hostId: 'h1',
          session: activeAgy,
        },
      ],
      activeId: 'agent:h1:agy:s-run',
      compact: false,
      workspaceSessions: historyItems,
      openSessionKeys: new Set(['h1:agy:s-run']),
      activeSessionKey: 'h1:agy:s-run',
      defaultPickerOpen: true,
      onSelect: () => {},
      onClose: () => {},
      onSelectWorkspaceSession: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );

  // Only the genuinely Hub-running AGY session spins; stale inProgress idle + Paseo mirror never spin
  assert.equal((html.match(/session-mark--running/g) ?? []).length, 1);
  // Unified filled <AgentProviderBadge /> in both tabs and picker rows
  assert.match(html, /agent-badge--agy[^>]*>AGY</);
  assert.match(html, /agent-badge--codex[^>]*>Codex</);
  assert.match(html, /agent-badge--claude-code[^>]*>Claude</);
  assert.match(html, /agent-badge--paseo[^>]*>Paseo</);
  assert.doesNotMatch(html, /provider-label--/);
  // Session context attributes present on picker rows
  assert.match(html, /data-context-type="session"[^>]*data-context-id="agy:s-run"/);

  // Full session context menu works for both picker session rows and open workspace tabs
  const calls: string[] = [];
  const handlers = {
    onOpenSession: () => calls.push('open'),
    onOpenSessionInSplit: () => calls.push('split'),
    onCopyDeepLink: () => calls.push('copy-link'),
    onRenameSession: () => calls.push('rename'),
    onToggleUnread: () => calls.push('unread'),
    onManageTags: () => calls.push('tags'),
    onForkSession: () => calls.push('fork'),
    onToggleArchive: () => calls.push('archive'),
  };
  const pickerMenu = buildWorkspaceTabBarContextMenu({
    contextType: 'session',
    contextId: 'agy:s-run',
    targetHostId: 'h1',
    items: [],
    workspaceSessions: historyItems,
    archivedSessions: [],
    unread: new Set(),
    activeSessionKey: null,
    onSelect: () => {},
    onClose: () => {},
    onSelectWorkspaceSession: () => calls.push('open-ws'),
    onClosePicker: () => {},
    sessionContextHandlers: handlers,
    t: tNow,
  });
  assert.ok(pickerMenu);
  const pickerIds = pickerMenu.filter((i) => i.kind !== 'separator').map((i) => i.id);
  for (const required of [
    'session-copy-link',
    'session-rename',
    'session-toggle-unread',
    'session-manage-tags',
    'session-fork',
    'session-toggle-archive',
  ]) {
    assert.ok(pickerIds.includes(required), `picker context menu missing ${required}`);
  }

  const tabMenu = buildWorkspaceTabBarContextMenu({
    contextType: 'workspace-tab',
    contextId: 'agent:h1:agy:s-run',
    items: [
      {
        id: 'agent:h1:agy:s-run',
        kind: 'agent',
        title: 'Active AGY',
        running: true,
        approval: false,
        dormant: false,
        hostId: 'h1',
        session: activeAgy,
      },
    ],
    workspaceSessions: historyItems,
    archivedSessions: [],
    unread: new Set(),
    activeSessionKey: 'h1:agy:s-run',
    onSelect: () => {},
    onClose: () => {},
    onSplitTab: () => {},
    onSelectWorkspaceSession: () => {},
    onClosePicker: () => {},
    sessionContextHandlers: handlers,
    t: tNow,
  });
  assert.ok(tabMenu);
  const tabIds = tabMenu.filter((i) => i.kind !== 'separator').map((i) => i.id);
  assert.ok(tabIds.includes('session-copy-link'));
  assert.ok(tabIds.includes('session-rename'));
  assert.ok(tabIds.includes('session-toggle-archive'));
  assert.ok(tabIds.includes('tab-close'));
});

test('Item 5 [P1]: mergeStreamSessionSummary preserves Paseo metadata, tags, customTitle, markedUnread, and externalBusy when omitted', () => {
  const existing = makeSession('agy:conv-9', {
    provider: 'agy',
    title: 'My Pinned Paseo Chat',
    customTitle: 'My Pinned Paseo Chat',
    originSource: 'paseo',
    paseoAgentId: 'paseo-agent-42',
    paseoProvider: 'agy',
    tags: ['Bug', 'Important'],
    markedUnread: true,
    status: 'running',
    externalBusy: true,
    liveOwner: 'external',
    externalActivity: {
      source: 'paseo-metadata',
      observedAt: Date.now() - 500,
      expiresAt: Date.now() + 119_500,
    },
  });

  const sparseStreamPayload = makeSession('agy:conv-9', {
    provider: 'agy',
    title: 'Raw stream title',
    status: 'running',
    preview: 'Updated preview from SSE',
  });
  // Ensure optional metadata keys are genuinely omitted (undefined)
  delete sparseStreamPayload.customTitle;
  delete sparseStreamPayload.originSource;
  delete sparseStreamPayload.paseoAgentId;
  delete sparseStreamPayload.tags;
  delete sparseStreamPayload.markedUnread;
  delete sparseStreamPayload.externalBusy;

  const merged = mergeStreamSessionSummary(existing, sparseStreamPayload);
  assert.equal(merged.customTitle, 'My Pinned Paseo Chat');
  assert.equal(merged.title, 'My Pinned Paseo Chat');
  assert.equal(merged.originSource, 'paseo');
  assert.equal(merged.paseoAgentId, 'paseo-agent-42');
  assert.deepEqual(merged.tags, ['Bug', 'Important']);
  assert.equal(merged.markedUnread, true);
  assert.equal(merged.externalBusy, true);
  assert.equal(merged.preview, 'Updated preview from SSE');

  // Explicit updates (e.g. externalBusy: false) are respected
  const unlocked = mergeStreamSessionSummary(merged, {
    ...sparseStreamPayload,
    status: 'idle',
    externalBusy: false,
    liveOwner: null,
  });
  assert.equal(unlocked.externalBusy, false);
  assert.equal(unlocked.status, 'idle');
});

test('Item 6 [P1]: DraftSessionView reuses created session on send retry, exposes AGY model/effort/mode, and enables Claude in turn-resume mode', async () => {
  const host = makeHost();
  const agyDraft = resolveDraftSession({
    hosts: [host],
    logicalProjects: [],
    workspaces: [sampleWorkspace],
    seed: { hostId: host.id, provider: 'agy', cwd: sampleWorkspace.cwd },
    id: 'draft-agy-1',
  });
  agyDraft.model = 'claude-opus-4-6';
  agyDraft.effort = 'high';
  agyDraft.agyMode = 'accept-edits';

  const agyHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: agyDraft,
      hosts: [host],
      workspaces: [sampleWorkspace],
      claudeResumeMode: 'turn-resume',
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(agyHtml, /data-testid="draft-composer-options"/);
  assert.match(agyHtml, /data-testid="composer-model-effort-trigger"/);
  assert.match(agyHtml, /aria-controls="draft-agy-mode-menu"/);
  assert.match(agyHtml, /Accept edits/);
  // Claude is enabled in default turn-resume mode without weakening the gate.
  assert.equal(providerCanSend(host, 'claude-code', [], 'turn-resume'), true);
  assert.equal(providerCanSend(host, 'claude-code', [], 'pty-only'), false);

  // In pty-only mode, Claude draft displays clear one-click Open Terminal button
  const claudeDraft = { ...agyDraft, provider: 'claude-code' as const };
  const ptyHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: claudeDraft,
      hosts: [host],
      workspaces: [sampleWorkspace],
      claudeResumeMode: 'pty-only',
      onChangeDraft: () => {},
      onSessionCreated: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.match(ptyHtml, /data-draft-claude-pty="true"/);
  assert.match(ptyHtml, /data-draft-open-terminal="true"/);

  // Retry after first send failure reuses created sessionId without creating orphan sessions
  let createCalls = 0;
  const agySendCalls: Array<{ sessionId: string; text: string; options: unknown }> = [];
  const origCreate = api.createSession;
  const origAgySend = api.agySend;
  let pending: PendingCreatedDraftSession | null = null;
  try {
    api.createSession = (async (_hostId, input) => {
      createCalls += 1;
      return {
        provider: 'agy',
        sessionId: 'agy:created-once',
        session: makeSession('agy:created-once', {
          provider: 'agy',
          cwd: input.cwd ?? null,
        }),
      };
    }) as typeof api.createSession;

    let failFirst = true;
    api.agySend = (async (_hostId, sessionId, text, options) => {
      agySendCalls.push({ sessionId, text, options });
      if (failFirst) {
        failFirst = false;
        throw new ApiError(503, 'Temporary send failure');
      }
      return { ok: true, mode: 'direct' };
    }) as typeof api.agySend;

    await assert.rejects(
      () =>
        submitDraftSession({
          host,
          draft: agyDraft,
          prompt: 'Hello AGY',
          matchedWorkspace: sampleWorkspace,
          pendingCreated: pending,
          onPendingCreated: (next) => {
            pending = next;
          },
        }),
      /Temporary send failure/,
    );
    assert.equal(createCalls, 1);
    assert.equal(pending?.result.sessionId, 'agy:created-once');

    // Second attempt retries send ONLY on the existing sessionId
    const result = await submitDraftSession({
      host,
      draft: agyDraft,
      prompt: 'Hello AGY',
      matchedWorkspace: sampleWorkspace,
      pendingCreated: pending,
      onPendingCreated: (next) => {
        pending = next;
      },
    });
    assert.equal(createCalls, 1, 'Retry must reuse existing sessionId without creating an orphan');
    assert.equal(result.id, 'agy:created-once');
    assert.equal(pending, null);
    assert.equal(agySendCalls.length, 2);
    assert.deepEqual(agySendCalls[1]?.options, {
      model: 'claude-opus-4-6',
      effort: 'high',
      mode: 'accept-edits',
    });
  } finally {
    api.createSession = origCreate;
    api.agySend = origAgySend;
  }
});

test('Item 7 [P1]: AGY TerminalPanel uses general workspace shell and ArtifactPanel shows true provider badge', () => {
  const agyTerminalHtml = renderToStaticMarkup(
    createElement(TerminalPanel, {
      hostId: 'host-local',
      sessionId: 'agy:conv-7',
      cwd: 'C:/Projects/demo',
      hostKind: 'local',
      provider: 'agy',
      onClose: () => {},
    }),
  );
  assert.match(agyTerminalHtml, /data-terminal-provider="agy"/);
  assert.match(agyTerminalHtml, /AGY Workspace Shell/);
  assert.doesNotMatch(agyTerminalHtml, /role="tablist"/);
  assert.doesNotMatch(agyTerminalHtml, />Codex TUI</);

  const store = new TranscriptStore();
  for (const [session, expectedLabel] of [
    [makeSession('agy:c1', { provider: 'agy', model: null }), 'AGY'],
    [makeSession('claude:c2', { provider: 'claude-code', model: null }), 'Claude'],
    [makeSession('paseo:c3', { provider: 'codex', source: 'paseo', model: null }), 'Paseo'],
  ] as const) {
    const html = renderToStaticMarkup(
      createElement(ArtifactPanel, {
        session,
        structure: [],
        store,
        approvals: [],
        approvalBusyId: null,
        onApprovalDecision: () => {},
        onClose: () => {},
        hostId: 'host-local',
        preview: null,
        onClearPreview: () => {},
        onOpenMedia: () => {},
      }),
    );
    assert.match(html, new RegExp(`>${expectedLabel}<`));
    assert.doesNotMatch(html, />Codex</);
  }
});

test('Item 8 [P1]: resolveSessionArchiveIdentity classifies claude: prefix as claude-code and strips prefix', () => {
  const claude = resolveSessionArchiveIdentity(
    'host-1',
    makeSession('claude:sess-abc-123', { provider: undefined, nativeId: undefined }),
  );
  assert.deepEqual(claude, {
    provider: 'claude-code',
    hostId: 'host-1',
    nativeId: 'sess-abc-123',
    identityKey: undefined,
  });

  const agy = resolveSessionArchiveIdentity(
    'host-1',
    makeSession('agy:conv-xyz', { provider: undefined, nativeId: undefined }),
  );
  assert.equal(agy.provider, 'agy');
  assert.equal(agy.nativeId, 'conv-xyz');

  const codex = resolveSessionArchiveIdentity(
    'host-1',
    makeSession('thr-123', { provider: undefined, nativeId: undefined }),
  );
  assert.equal(codex.provider, 'codex');
  assert.equal(codex.nativeId, 'thr-123');
});

test('Item 9 [P2]: Clearing customTitle restores original title and sessionMeta avoids false toasts', () => {
  const base = makeSession('s1', {
    title: 'Original Thread Title',
    customTitle: null,
    preview: 'Fallback preview text',
  });
  const renamed = applySessionRenameResult(base, 'My Custom Name', 'Untitled session');
  assert.equal(renamed.title, 'My Custom Name');
  assert.equal(renamed.customTitle, 'My Custom Name');
  assert.equal(renamed.originalTitle, 'Original Thread Title');

  const cleared = applySessionRenameResult(renamed, null, 'Untitled session');
  assert.equal(cleared.customTitle, null);
  assert.equal(cleared.title, 'Original Thread Title');

  // If session was hydrated with only customTitle + preview, clearing falls back to preview (never stuck on deleted customTitle)
  const hydratedCustom = makeSession('s2', {
    title: 'Old Custom Name',
    customTitle: 'Old Custom Name',
    preview: 'First user prompt line\nsecond line',
  });
  const clearedHydrated = applySessionRenameResult(hydratedCustom, null, 'Untitled session');
  assert.equal(clearedHydrated.title, 'First user prompt line');

  // Verify useSessionMetaActions awaits copyText & toggleSessionArchive and ConsoleView passes selectLiveSession
  const metaSource = fs.readFileSync(
    path.join(srcDir, 'views/console/useSessionMetaActions.ts'),
    'utf8',
  );
  assert.match(metaSource, /await desktopBridge\.copyText\(link\.url\)/);
  assert.match(metaSource, /setError\(messageOf\(cause,\s*t\('console\.sessionMeta\.copyError'\)\)\)/);
  assert.match(metaSource, /const ok = await toggleSessionArchive\(hostId, target, archived\)/);
  assert.match(metaSource, /if \(ok === false\) return;/);

  const consoleSource = fs.readFileSync(
    path.join(srcDir, 'views/ConsoleView.tsx'),
    'utf8',
  );
  assert.match(consoleSource, /useSessionMetaActions\(\{[\s\S]*?selectSession:\s*selectLiveSession/);
});

test('Item 10 [P2]: Composer exposes AGY mode/model/effort controls & running feedback, and Transcript guards TurnNavRail scroll race + session reset', () => {
  const agyComposerHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-local',
      sessionId: 'agy:conv-10',
      provider: 'agy',
      agyConversationId: 'conv-10',
      running: true,
      activeTurnId: 'turn-1',
    }),
  );
  assert.match(agyComposerHtml, /data-composer-agy-mode="default"/);
  assert.match(agyComposerHtml, /composer-chip--model/);
  assert.match(agyComposerHtml, /composer-chip--effort/);

  const composerSource = fs.readFileSync(
    path.join(srcDir, 'components/Composer.tsx'),
    'utf8',
  );
  assert.match(composerSource, /composer\.error\.turnRunningInterruptHint/);
  assert.match(composerSource, /mode:\s*menus\.agyMode \|\| undefined/);

  // TurnNavRail smooth scroll suppresses auto-load-older race
  assert.ok(PROGRAMMATIC_SCROLL_SUPPRESS_MS >= 400);
  assert.equal(
    shouldAutoLoadOlder({
      scrollTop: 0,
      hiddenOlder: 20,
      hasServerOlder: true,
      loadingOlderHistory: false,
      suppressAutoLoad: true,
    }),
    null,
  );
  assert.equal(
    shouldAutoLoadOlder({
      scrollTop: 0,
      hiddenOlder: 20,
      hasServerOlder: true,
      loadingOlderHistory: false,
      suppressAutoLoad: false,
    }),
    'window',
  );

  // Transcript resets expandedTurns & collapsedTools on sessionId change
  const transcriptSource = fs.readFileSync(
    path.join(srcDir, 'components/Transcript.tsx'),
    'utf8',
  );
  assert.match(transcriptSource, /setExpandedTurns\([\s\S]*?setCollapsedTools\([\s\S]*?\}, \[sessionId\]\)/);
});

test('Item 11: Claude Code resume mode persists locally, syncs with /api/settings/claude-mode with graceful fallback, renders settings card, and CSS is theme-clean', async () => {
  const storage = makeStorage();
  assert.equal(loadClaudeResumeMode(storage), 'turn-resume');
  saveClaudeResumeMode('pty-only', storage);
  assert.equal(loadClaudeResumeMode(storage), 'pty-only');

  const origGet = api.claudeModeSettings;
  const origPut = api.updateClaudeModeSettings;
  try {
    // Backend unavailable (404) -> graceful local fallback
    api.updateClaudeModeSettings = (async () => {
      throw new ApiError(404, 'Not found');
    }) as typeof api.updateClaudeModeSettings;
    const fallbackResult = await updateClaudeResumeMode('turn-resume', storage);
    assert.deepEqual(fallbackResult, { mode: 'turn-resume', synced: false });
    assert.equal(loadClaudeResumeMode(storage), 'turn-resume');

    // Backend available -> syncs both ways
    api.claudeModeSettings = (async () => ({
      mode: 'pty-only',
    })) as typeof api.claudeModeSettings;
    const synced = await syncClaudeResumeModeFromServer(storage);
    assert.equal(synced, 'pty-only');
    assert.equal(loadClaudeResumeMode(storage), 'pty-only');

    api.updateClaudeModeSettings = (async (nextMode) => ({
      mode: nextMode,
    })) as typeof api.updateClaudeModeSettings;
    const saved = await updateClaudeResumeMode('turn-resume', storage);
    assert.deepEqual(saved, { mode: 'turn-resume', synced: true });
  } finally {
    api.claudeModeSettings = origGet;
    api.updateClaudeModeSettings = origPut;
  }

  setLocale('zh-CN');
  const cardHtml = renderToStaticMarkup(
    createElement(ClaudeModeSettingsCard, { modeOverride: 'turn-resume' }),
  );
  assert.match(cardHtml, /data-claude-mode-settings="true"/);
  assert.match(cardHtml, /data-claude-mode-value="turn-resume"/);
  assert.match(cardHtml, /按轮次直连续聊（默认 · 完结自动释放锁）/);
  assert.match(cardHtml, /仅 PTY 终端模式/);
  assert.match(cardHtml, /aria-checked="true"[^>]*data-claude-mode-option="turn-resume"/);
  setLocale('en-US');

  // Verify standalone CSS hygiene (zero literal colors, zero transitions, valid theme.css tokens)
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );
  const raw = fs.readFileSync(
    path.join(stylesDir, 'components/49-claude-mode-fixes.css'),
    'utf8',
  );
  assert.ok(raw.split(/\r?\n/).length <= 650);
  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false);
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false);
  assert.equal(/\btransition\s*:/i.test(clean), false);
  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  assert.deepEqual(
    usedVars.filter((name) => !definedVars.has(name)),
    [],
  );
});
