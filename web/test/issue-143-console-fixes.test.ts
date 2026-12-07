import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import type { AcpUsage, Host, SessionSummary, Workspace } from '../src/lib/api';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const { ArtifactPanel } = await import('../src/components/ArtifactPanel');
const { ServicePanel } = await import('../src/components/ServicePanel');
const { ConsoleArtifacts } = await import('../src/views/console/ConsoleArtifacts');
const { SessionUsageMetrics } = await import('../src/components/SessionUsageMetrics');
const { Transcript } = await import('../src/components/Transcript');
const { WorkspaceOnboardingCard } = await import('../src/components/WorkspaceOnboardingCard');
const { PaseoHostTree } = await import('../src/components/rail/PaseoHostTree');
const { DraftSessionView } = await import('../src/components/DraftSessionView');
const { resolveDraftSession } = await import('../src/lib/draftSession');
const {
  prepareReadonlyContinuationDraft,
  continueReadonlySessionInSovrel,
} = await import('../src/lib/readonlySession');
const {
  isSessionActivelyRunning,
  resolveSessionMark,
} = await import('../src/lib/sessionStatus');
const { groupHostWorkspaces, summarizeWorkspaceStatus } = await import(
  '../src/lib/projectGroups'
);
const { readUsage, resolveTurnOutputMetrics } = await import('../src/lib/sessionUsage');
const { api } = await import('../src/lib/api');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

const localHost: Host = {
  id: 'host-local',
  name: 'Local Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: Date.now(),
  error: null,
  serverVersion: '0.1.59',
  providers: ['codex', 'agy'],
};

const sampleWorkspace: Workspace = {
  id: 'ws-alpha',
  hostId: localHost.id,
  projectId: 'proj-alpha',
  cwd: 'C:\\Projects\\alpha-workspace',
  kind: 'checkout',
  branch: 'main',
  createdAt: 1,
  updatedAt: 1,
  verification: {
    id: 'pm-1',
    hostId: localHost.id,
    workspaceId: 'ws-alpha',
    localRoot: 'C:\\Projects\\alpha-workspace',
    hostRoot: 'C:\\Projects\\alpha-workspace',
    state: 'verified',
    platform: 'win32',
    caseSensitivity: 'insensitive',
    homePath: null,
    verifiedAt: 1,
    errorCode: null,
    error: null,
    updatedAt: 1,
  },
};

test('#9: ConsoleArtifacts keys LazyPanels uniquely and ArtifactPanel/ServicePanel guard non-array props', () => {
  setLocale('zh-CN');
  const artifactsSource = fs.readFileSync(
    path.resolve(here, '../src/views/console/ConsoleArtifacts.tsx'),
    'utf8',
  );
  assert.match(artifactsSource, /key="inspector-preview"/);
  assert.match(artifactsSource, /key="inspector-terminal"/);
  assert.match(artifactsSource, /key="inspector-artifact"/);
  assert.match(artifactsSource, /cacheKey="inspector-preview"/);
  assert.match(artifactsSource, /cacheKey="inspector-terminal"/);
  assert.match(artifactsSource, /cacheKey="inspector-artifact"/);

  // Even if callers accidentally pass undefined arrays, neither panel throws "_ is not iterable".
  const store = new TranscriptStore();
  const artifactHtml = renderToStaticMarkup(
    createElement(ArtifactPanel, {
      session: null,
      structure: undefined as unknown as never[],
      store,
      approvals: undefined as unknown as never[],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      onClose: () => {},
      hostId: null,
      preview: null,
      onClearPreview: () => {},
      onOpenMedia: () => {},
    }),
  );
  assert.match(artifactHtml, /artifact-panel/);

  const serviceHtml = renderToStaticMarkup(
    createElement(ServicePanel, {
      services: undefined as unknown as never[],
      hosts: undefined as unknown as never[],
      activeServiceId: null,
      onOpenService: () => {},
      onClose: () => {},
    }),
  );
  assert.match(serviceHtml, /service-panel/);

  // Switching panelMode across preview / terminal / changes renders without throwing.
  const baseProps = {
    artifactOpen: true,
    resizing: null as null,
    startResize: () => {},
    services: [],
    hosts: [localHost],
    activeTab: null,
    openServiceTab: () => {},
    setArtifactOpen: () => {},
    selectedHostId: localHost.id,
    selectedSessionId: 'sess-1',
    session: {
      id: 'sess-1',
      title: 'Test session',
      cwd: sampleWorkspace.cwd,
      nativeProjectId: null,
      projectId: null,
      source: 'codex',
      updatedAt: 100,
      createdAt: 100,
      status: 'idle' as const,
      model: 'gpt-5',
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: 'unknown' as const,
    },
    selectedHost: localHost,
    selectedClaude: false,
    preview: null,
    setPreview: () => {},
    openMedia: () => {},
    structure: [],
    store,
    approvals: [],
    approvalBusyId: null,
    decideApproval: async () => {},
    selectSession: () => {},
    terminalHandoff: null,
    onHandoffPasted: () => {},
  };

  for (const panelMode of ['changes', 'preview', 'terminal', 'changes', 'preview'] as const) {
    const html = renderToStaticMarkup(
      createElement(ConsoleArtifacts, { ...baseProps, panelMode }),
    );
    assert.ok(html.includes('pane-splitter--artifact'), `mode=${panelMode} must render`);
  }
});

test('#12 & #3: SessionUsageMetrics and Transcript TurnFooterMeta show context, tokens, cache hit rate, speed, and duration', () => {
  setLocale('zh-CN');
  const parsed = readUsage({
    used: 164_554,
    size: 272_000,
    steps: 7,
    lastInputTokens: 164_554,
    lastCachedInputTokens: 155_010,
    cacheHitRate: 94.2,
    lastOutputTokens: 2_340,
    lastDurationMs: 37_500,
    tokensPerSecond: 62.4,
    sampledAt: 1_700_000_000_000,
  });
  assert.ok(parsed);
  assert.equal(parsed.lastInputTokens, 164_554);
  assert.equal(parsed.lastCachedInputTokens, 155_010);
  assert.equal(parsed.cacheHitRate, 94.2);

  const metricsHtml = renderToStaticMarkup(
    createElement(SessionUsageMetrics, { usage: parsed }),
  );
  assert.match(metricsHtml, /上下文 165K \/ 272K/);
  assert.match(metricsHtml, /7 步/);
  assert.match(metricsHtml, /最近输出 2\.3K/);
  assert.match(metricsHtml, /缓存 94\.2%/);
  assert.match(metricsHtml, /62\.4 tok\/s/);
  assert.match(metricsHtml, /37\.5s/);

  // ConsoleMain must directly import SessionUsageMetrics instead of wrapping it in LazyPanel.
  const consoleMainSource = fs.readFileSync(
    path.resolve(here, '../src/views/console/ConsoleMain.tsx'),
    'utf8',
  );
  assert.match(
    consoleMainSource,
    /import\s*\{\s*SessionUsageMetrics\s*\}\s*from\s*['"]\.\.\/\.\.\/components\/SessionUsageMetrics['"]/,
  );

  // Latest completed turn inherits session usage fallback if per-turn token counts were omitted (never only "7m 46s").
  const store = new TranscriptStore();
  store.reset([
    {
      id: 'turn-1',
      status: 'completed',
      startedAt: 1_000,
      completedAt: 467_000,
      durationMs: 466_000,
      items: [
        { id: 'u1', type: 'userMessage', text: 'Analyze metrics' },
        { id: 'a1', type: 'agentMessage', text: 'Done!' },
      ],
    },
  ]);

  const fallbackMetrics = resolveTurnOutputMetrics(store.getStructure()[0]!, parsed);
  assert.equal(fallbackMetrics.inputTokens, 164_554);
  assert.equal(fallbackMetrics.outputTokens, 2_340);
  assert.equal(fallbackMetrics.cacheHitRate, 94.2);
  assert.equal(fallbackMetrics.tokensPerSecond, 62.4);

  const transcriptHtml = renderToStaticMarkup(
    createElement(Transcript, {
      structure: store.getStructure(),
      store,
      approvals: [],
      approvalBusyId: null,
      onApprovalDecision: () => {},
      showActivity: false,
      latestUsage: parsed as AcpUsage,
    }),
  );
  assert.match(transcriptHtml, /data-turn-meta="turn-1"/);
  assert.match(transcriptHtml, /data-turn-action="copy"/);
  assert.match(transcriptHtml, /data-turn-action="fork"/);
  assert.match(transcriptHtml, /2,340 tok/);
  assert.match(transcriptHtml, /缓存 94\.2%/);
  assert.match(transcriptHtml, /62\.4 tok\/s/);
  assert.match(transcriptHtml, /7m 46s/);
});

test('#5: Static history and stale inProgress turns never render ghost running spinners in rail', () => {
  setLocale('zh-CN');
  const sessions: SessionSummary[] = [
    {
      id: 'codex-stale-idle',
      hostId: localHost.id,
      title: 'Static idle with stale lastTurnStatus',
      cwd: sampleWorkspace.cwd,
      nativeProjectId: null,
      projectId: null,
      source: 'codex',
      updatedAt: 1000,
      createdAt: 1000,
      status: 'idle',
      lastTurnStatus: 'inProgress',
      model: 'gpt-5',
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: 'unknown',
    },
    {
      id: 'paseo:agent-1',
      hostId: localHost.id,
      title: 'Paseo static mirror',
      cwd: sampleWorkspace.cwd,
      nativeProjectId: null,
      projectId: null,
      source: 'paseo',
      updatedAt: 900,
      createdAt: 900,
      status: 'running',
      model: null,
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: 'linked-readonly',
    },
    {
      id: 'agy:local-brain-1',
      hostId: localHost.id,
      title: 'Local AGY static brain',
      cwd: sampleWorkspace.cwd,
      nativeProjectId: null,
      projectId: null,
      source: 'agy-local',
      updatedAt: 800,
      createdAt: 800,
      status: 'running',
      model: null,
      reasoningEffort: null,
      preview: null,
      liveOwner: null,
      ownership: 'linked-readonly',
    },
  ];

  for (const entry of sessions) {
    assert.equal(isSessionActivelyRunning(entry), false, `${entry.id} must not be running`);
    assert.equal(resolveSessionMark(entry), 'done', `${entry.id} must resolve to done`);
  }

  const summary = summarizeWorkspaceStatus(localHost.id, sessions);
  assert.equal(summary.runningCount, 0);
  assert.equal(summary.approvalCount, 0);

  const hostNodes = groupHostWorkspaces(
    [localHost],
    new Map([[localHost.id, sessions]]),
    new Map(),
    [],
    { workspaces: [sampleWorkspace] },
  );
  const treeHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: hostNodes[0]!.workspaces[0]!.workspaceKey,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: new Set([hostNodes[0]!.workspaces[0]!.workspaceKey]),
      onToggleHost: () => {},
      onToggleUnmanaged: () => {},
      onSelectWorkspace: () => {},
      onAddWorkspace: () => {},
      onNewSessionForWorkspace: () => {},
    }),
  );
  assert.doesNotMatch(treeHtml, /session-mark--running/);
  assert.doesNotMatch(treeHtml, /进行中/);

  // A genuinely active live session still renders as running.
  const activeSession: SessionSummary = {
    ...sessions[0]!,
    id: 'codex-live-running',
    status: 'running',
    liveOwner: 'hub',
    ownership: 'hub-owned',
  };
  assert.equal(isSessionActivelyRunning(activeSession), true);
  assert.equal(resolveSessionMark(activeSession), 'running');
});

test('#8 & #4: DraftSessionView renders modeless empty chat, locks original cwd on continuation, and never drops cwd on retry', async () => {
  setLocale('zh-CN');
  const readonlySession: SessionSummary = {
    id: 'paseo:conv-99',
    hostId: localHost.id,
    title: 'Debug gateway issue',
    cwd: 'C:\\Projects\\alpha-workspace\\subdir',
    nativeProjectId: null,
    projectId: null,
    source: 'paseo',
    updatedAt: 1000,
    createdAt: 1000,
    status: 'idle',
    model: 'gpt-5',
    reasoningEffort: null,
    preview: 'Investigating cwd',
    liveOwner: null,
    ownership: 'linked-readonly',
  };

  const continuationSeed = prepareReadonlyContinuationDraft({
    hostId: localHost.id,
    session: readonlySession,
    workspaces: [sampleWorkspace],
    contextSummary: 'Continued from Paseo session...',
  });
  assert.equal(continuationSeed.hostId, localHost.id);
  assert.equal(continuationSeed.workspaceId, sampleWorkspace.id);
  assert.equal(continuationSeed.cwd, readonlySession.cwd);
  assert.equal(continuationSeed.lockWorkspace, true);
  assert.equal(continuationSeed.initialText, 'Continued from Paseo session...');

  const draft = resolveDraftSession({
    hosts: [localHost],
    logicalProjects: [],
    workspaces: [sampleWorkspace],
    seed: continuationSeed,
    id: 'draft-test-1',
  });
  assert.equal(draft.cwd, readonlySession.cwd);
  assert.equal(draft.workspaceId, sampleWorkspace.id);
  assert.equal(draft.lockWorkspace, true);

  const draftHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft,
      hosts: [localHost],
      workspaces: [sampleWorkspace],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(draftHtml, /data-testid="draft-session-view"/);
  assert.match(draftHtml, /data-draft-provider="codex"/);
  assert.match(draftHtml, /data-draft-provider="agy"/);
  assert.match(draftHtml, /data-draft-provider="claude-code"/);
  assert.match(draftHtml, /已锁定原目录/);
  assert.match(draftHtml, /Continued from Paseo session\.\.\./);

  // Verify continueReadonlySessionInSovrel passes cwd + workspaceId + provider and never retries without cwd.
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const origCreate = api.createSession;
  const origAgySend = api.agySend;
  try {
    api.createSession = (async (hostId, input) => {
      calls.push({ method: 'createSession', args: [hostId, input] });
      return {
        provider: 'agy',
        sessionId: 'agy:new-1',
        session: {
          ...readonlySession,
          id: 'agy:new-1',
          cwd: input.cwd ?? null,
          workspaceId: input.workspaceId ?? null,
          provider: 'agy',
        },
      };
    }) as typeof api.createSession;
    api.agySend = (async (hostId, sessionId, text) => {
      calls.push({ method: 'agySend', args: [hostId, sessionId, text] });
      return { ok: true, mode: 'direct' };
    }) as typeof api.agySend;

    const created = await continueReadonlySessionInSovrel({
      hostId: localHost.id,
      session: readonlySession,
      workspaces: [sampleWorkspace],
      contextSummary: 'Handoff text',
      provider: 'agy',
    });
    assert.equal(created.id, 'agy:new-1');
    assert.equal(created.cwd, readonlySession.cwd);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0]!.args, [
      localHost.id,
      {
        provider: 'agy',
        workspaceId: sampleWorkspace.id,
        cwd: readonlySession.cwd,
        model: undefined,
        permission: 'default',
      },
    ]);

    // When createSession rejects, it must NOT silently retry without cwd/workspaceId!
    let retryCount = 0;
    api.createSession = (async () => {
      retryCount += 1;
      throw new Error('workspace unverified');
    }) as typeof api.createSession;
    await assert.rejects(
      () =>
        continueReadonlySessionInSovrel({
          hostId: localHost.id,
          session: readonlySession,
          workspaces: [sampleWorkspace],
          contextSummary: 'Handoff text',
        }),
      /workspace unverified/,
    );
    assert.equal(retryCount, 1, 'must never retry createSession without cwd');
  } finally {
    api.createSession = origCreate;
    api.agySend = origAgySend;
  }
});

test('#1: Quick Resume card never overflows its right border across desktop and narrow viewports', async (context) => {
  const cssRaw = fs.readFileSync(
    path.join(stylesDir, 'components/48-console-draft-metrics.css'),
    'utf8',
  );
  assert.ok(cssRaw.split(/\r?\n/).length <= 650);
  const cleanCss = cssRaw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(cleanCss), false, 'no hex colors in 48-console-draft-metrics.css');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(cleanCss), false, 'no rgb/hsl colors');

  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for Quick Resume overflow check');
    return;
  }

  setLocale('zh-CN');
  const fullCss = loadCss('theme.css', 'components.css');
  const longTitle =
    '这是一个非常非常非常长且包含路径 C:/Projects/ai-agent-workspace-wt-143/web/src/components/WorkspaceOnboardingCard.tsx 的历史会话标题用来测试快速继续卡片是否溢出右边界';
  const cardMarkup = renderToStaticMarkup(
    createElement(WorkspaceOnboardingCard, {
      scopeHostName: '全部 Host · Local Workstation Primary Node',
      hostCount: 3,
      visibleSessionCount: 42,
      cliProbe: {
        status: 'ready',
        detail: 'CODEX、AGY、Claude 已在 Local Workstation 上就绪 (C:/Users/admin/AppData/Roaming/npm/codex.cmd)',
      },
      recentSessions: [
        {
          hostId: localHost.id,
          hostName: 'Local Workstation Long Name',
          session: {
            id: 's1',
            title: longTitle,
            cwd: sampleWorkspace.cwd,
            nativeProjectId: null,
            projectId: null,
            source: 'codex',
            updatedAt: Date.now() - 60_000,
            createdAt: Date.now() - 120_000,
            status: 'idle',
            model: 'gpt-5',
            reasoningEffort: null,
            preview: null,
            liveOwner: null,
            ownership: 'unknown',
          },
        },
      ],
      onSelectSession: () => {},
      onCheckCli: () => {},
      onAddHost: () => {},
      onNewSession: () => {},
    }),
  );

  try {
    for (const width of [1440, 1024, 768, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      await page.setContent(
        `<style>${fullCss}</style><div class="workbench"><div class="workbench-empty">${cardMarkup}</div></div>`,
      );
      const result = await page.evaluate(() => {
        const card = document.querySelector<HTMLElement>('[data-testid="workspace-quick-resume"]');
        if (!card) return { found: false, maxOverflow: 999, docOverflow: true };
        const cardRect = card.getBoundingClientRect();
        let maxOverflow = 0;
        for (const child of Array.from(card.querySelectorAll<HTMLElement>('*'))) {
          const rect = child.getBoundingClientRect();
          if (rect.width === 0 && rect.height === 0) continue;
          const over = rect.right - cardRect.right;
          if (over > maxOverflow) maxOverflow = over;
        }
        return {
          found: true,
          cardWidth: cardRect.width,
          maxOverflow,
          docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      });
      assert.equal(result.found, true);
      assert.equal(result.docOverflow, false, `width=${width} must not overflow document`);
      assert.ok(
        result.maxOverflow <= 1,
        `width=${width} Quick Resume child overflowed card right border by ${result.maxOverflow}px`,
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
