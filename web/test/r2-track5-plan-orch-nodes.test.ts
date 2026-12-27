import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { Host, LogicalProject, TaskItem, CodexWorkerSnapshot } from '../src/lib/api';
import { TELEMETRY_DEFAULT_METRICS } from '../src/lib/telemetryPrefs';

Object.assign(globalThis, { React });

const { PlanView } = await import('../src/views/plan/PlanView');
const { PlanSourcesSidebar } = await import('../src/views/plan/PlanSourcesSidebar');
const { PlanSettingsBar } = await import('../src/views/plan/PlanSettingsBar');
const { OrchestrateView } = await import('../src/views/orchestrate/OrchestrateView');
const { OrchestrateGuidanceCard } = await import('../src/views/orchestrate/OrchestrateGuidanceCard');
const { OrchestrateTasksCard } = await import('../src/views/orchestrate/OrchestrateTasksCard');
const { OrchestrateMemoryCard } = await import('../src/views/orchestrate/OrchestrateMemoryCard');
const { DelegationPresetEditor } = await import('../src/views/orchestrate/DelegationPresetEditor');
const { HostCardMetrics } = await import('../src/views/nodes/HostCardMetrics');
const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');
const { NodesSecretBundlesSection } = await import('../src/views/nodes/NodesSecretBundlesSection');
const { NodesDeviceSlotsList } = await import('../src/views/nodes/NodesDeviceSlotsList');
const { SecretBundleAgentCards } = await import('../src/views/nodes/SecretBundleAgentCards');

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const host: Host = {
  id: 'h-local',
  name: 'Win Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: null,
  providers: [{ id: 'codex', available: true }],
};

const project: LogicalProject = {
  id: 'proj-1',
  name: 'Sovrel Demo',
  workspaces: [],
};

test('owned CSS files obey token-only, zero-literal, zero-backdrop-filter, and overflow fixes', () => {
  const cssFiles = [
    'src/styles/components/87-plan-board-upgrade.css',
    'src/styles/components/55-views-polish.css',
    'src/styles/components/74-delegation-presets.css',
    'src/styles/components/87-settings-ia-orchestrate.css',
    'src/styles/components/59-quota-services-sync.css',
    'src/styles/components/60-nodes-clean.css',
    'src/styles/components/87-telemetry-5slot.css',
  ];
  for (const rel of cssFiles) {
    const content = fs.readFileSync(path.join(WEB_ROOT, rel), 'utf8');
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= 800, `${rel} exceeded 800 lines (${lines})`);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(content), false, `${rel}: hex literal found`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(content), false, `${rel}: rgb/hsl literal found`);
    assert.equal(/backdrop-filter/i.test(content), false, `${rel}: backdrop-filter found`);
    assert.equal(/\/\*[\s\S]*?#\d+[\s\S]*?\*\//.test(content), false, `${rel}: #123 issue comment found`);
  }

  const evoLines = fs.readFileSync(path.join(WEB_ROOT, 'src/styles/components/89-visual-evolution.css'), 'utf8').split(/\r?\n/);
  const evoSlice = evoLines.slice(104, 130).join('\n');
  assert.match(evoSlice, /minmax\(20px,\s*auto\)/);

  const nodesClean = fs.readFileSync(path.join(WEB_ROOT, 'src/styles/components/60-nodes-clean.css'), 'utf8');
  assert.doesNotMatch(nodesClean, /max-height:\s*(?:20|24|44)px/);
  assert.doesNotMatch(nodesClean, /(?<![a-z-])height:\s*104px/);

  const polish = fs.readFileSync(path.join(WEB_ROOT, 'src/styles/components/55-views-polish.css'), 'utf8');
  assert.doesNotMatch(polish, /max-width:\s*180px/);

  const orchLines = fs.readFileSync(path.join(WEB_ROOT, 'src/views/orchestrate/OrchestrateView.tsx'), 'utf8').split(/\r?\n/).length;
  assert.ok(orchLines <= 650, `OrchestrateView.tsx must be <= 650 lines (got ${orchLines})`);

  for (const loc of ['zh-CN', 'en-US']) {
    const shellLines = fs.readFileSync(path.join(WEB_ROOT, `src/i18n/locales/${loc}/shell.ts`), 'utf8').split(/\r?\n/).length;
    assert.ok(shellLines <= 795, `${loc}/shell.ts must be <= 795 lines (got ${shellLines})`);
  }
});

test('Item 10: PlanSourcesSidebar, PlanSettingsBar toggle, and PlanView opt-in GitHub banner', () => {
  setLocale('zh-CN');
  const sidebarHtml = renderToStaticMarkup(
    React.createElement(PlanSourcesSidebar, {
      projects: [project],
      projectId: 'proj-1',
      catalog: {
        source: 'managed-only',
        queriedGitHubApi: false,
        projects: [
          {
            id: 'proj-1',
            name: 'Sovrel Demo',
            mode: 'github',
            syncGitHubBoard: false,
            githubRepo: 'acme/sovrel',
            githubProjectNumber: 3,
            definitionWorkspaceId: 'ws-1',
            workspaceCount: 1,
            detectedGithubRepo: 'acme/sovrel',
            hasSovrelDocs: true,
            workspaces: [],
          },
        ],
        workspaces: [
          {
            id: 'ws-1',
            projectId: 'proj-1',
            hostId: 'h-local',
            hostName: 'Win Workstation',
            hostKind: 'local',
            cwd: 'C:/Projects/sovrel',
            label: 'sovrel',
            branch: 'main',
            kind: 'checkout',
            verified: true,
            hasSovrelDir: true,
            hasProjectYaml: true,
            hasLegacyPmJson: false,
            hasIssuesDir: true,
            hasRoadmap: true,
            detectedGithubRepo: 'acme/sovrel',
          },
        ],
        taskWorkspaces: [],
      },
      onSelectProject: () => {},
      onToggleSyncGitHub: () => {},
      onBindWorkspace: () => {},
    }),
  );
  assert.match(sidebarHtml, /data-testid="plan-sources-sidebar"/);
  assert.match(sidebarHtml, /acme\/sovrel/);
  assert.match(sidebarHtml, /读取 GitHub 看板 \/ Issues/);
  assert.match(sidebarHtml, /不拉取你的 GitHub 全量仓库/);

  const settingsHtml = renderToStaticMarkup(
    React.createElement(PlanSettingsBar, {
      projects: [project],
      projectId: 'proj-1',
      onSelectProject: () => {},
      config: {
        userId: 'u1',
        projectId: 'proj-1',
        mode: 'github',
        mdRoot: '.sovrel',
        roadmapPath: 'docs/roadmap.md',
        githubRepo: 'acme/sovrel',
        githubProjectNumber: 3,
        syncGitHubBoard: false,
        branchTemplate: 'feat/{id}',
        worktreeRoot: null,
        createdAt: 1,
        updatedAt: 1,
      },
      capabilities: null,
      onConfigSaved: () => {},
      onReload: () => {},
    }),
  );
  assert.match(settingsHtml, /data-testid="plan-settings-sync-gh-toggle"/);
  assert.match(settingsHtml, /启用 GitHub 看板 \/ Issues 读取/);

  const planHtml = renderToStaticMarkup(
    React.createElement(PlanView, {
      logicalProjects: [project],
      initialData: {
        config: {
          userId: 'u1',
          projectId: 'proj-1',
          mode: 'github',
          mdRoot: '.sovrel',
          roadmapPath: 'docs/roadmap.md',
          githubRepo: 'acme/sovrel',
          githubProjectNumber: null,
          syncGitHubBoard: false,
          branchTemplate: 'feat/{id}',
          worktreeRoot: null,
          createdAt: 1,
          updatedAt: 1,
        },
        capabilities: {
          markdown: { available: true, mdRoot: '.sovrel', hasRoadmap: false },
          github: {
            available: true, version: '2.95.0', supportsSubIssues: true,
            authenticated: true, login: 'me', scopes: ['repo'], missingScopes: [],
            remediationCommand: null, warning: null,
          },
        },
        items: [],
        conflicts: [],
        phases: [],
        docs: [],
      },
    }),
  );
  assert.match(planHtml, /data-testid="plan-github-optin-banner"/);
  assert.match(planHtml, /data-testid="plan-sources-sidebar"/);
});

test('Item 11: Orchestrate ordering, localization, stale failures, guidance toggle, memory search, and editor hint', () => {
  setLocale('zh-CN');
  const now = Date.now();
  const workers: CodexWorkerSnapshot[] = [
    {
      execution: {
        executionId: 'exec-123456789',
        delegationId: 'del-1',
        state: 'running',
        updatedAt: now - 5_000,
      },
    } as unknown as CodexWorkerSnapshot,
  ];
  const orchHtml = renderToStaticMarkup(
    React.createElement(OrchestrateView, {
      hosts: [host],
      onOpenSession: () => {},
      onOpenTasks: () => {},
      onOpenInbox: () => {},
      onOpenDelegationCompose: () => {},
      onOpenDelegationReview: () => {},
      onOpenWorkerInspector: () => {},
      onOpenSettings: () => {},
      initialWorkers: workers,
      initialDelegations: [
        {
          id: 'del-1',
          taskPrompt: 'Audit repo',
          targetHostId: 'h-local',
          targetProviderId: 'codex',
          permission: 'readonly',
          createdAt: now - 5_000,
          updatedAt: now - 5_000,
        },
      ] as never,
      workflowPresets: [
        {
          pluginId: 'p1',
          pluginName: 'P1',
          id: 'wp-1',
          title: 'Preset 1',
          description: 'Desc',
          role: 'Reviewer',
          instructions: 'Check',
          suggestedChecks: [],
        },
      ],
      autoLoad: false,
    }),
  );
  assert.ok(orchHtml.indexOf('orchestrate-workers-list') < orchHtml.indexOf('delegation-presets'));
  assert.ok(orchHtml.indexOf('orchestrate-workers-list') < orchHtml.indexOf('orchestrate-workflow-presets'));
  assert.match(orchHtml, /运行中/);
  assert.match(orchHtml, /只读/);
  assert.doesNotMatch(orchHtml, /role="progressbar"/);

  const guidanceHtml = renderToStaticMarkup(
    React.createElement(OrchestrateGuidanceCard, {
      onApplyTemplate: () => {},
      onOpenChatDelegation: () => {},
    }),
  );
  assert.match(guidanceHtml, /data-testid="orchestrate-guidance-toggle"/);

  const tasks: TaskItem[] = [
    {
      id: 't-recent',
      kind: 'delegation',
      state: 'running',
      hostId: 'h-local',
      hostName: 'Win',
      provider: 'codex',
      updatedAt: now - 60_000,
    } as unknown as TaskItem,
    {
      id: 't-stale',
      kind: 'delegation',
      state: 'failed',
      hostId: 'h-local',
      hostName: 'Win',
      provider: 'codex',
      errorCode: 'timeout',
      updatedAt: now - 30 * 60 * 60 * 1000,
    } as unknown as TaskItem,
  ];
  const tasksHtml = renderToStaticMarkup(
    React.createElement(OrchestrateTasksCard, {
      tasks,
      tasksError: '',
      onOpenTasks: () => {},
      onOpenInbox: () => {},
      onOpenSession: () => {},
    }),
  );
  assert.match(tasksHtml, /data-testid="orchestrate-stale-failures"/);
  assert.match(tasksHtml, /历史失败记录（1）/);

  const memoryHtml = renderToStaticMarkup(
    React.createElement(OrchestrateMemoryCard, {
      memoryIndex: {
        revision: 'memory-cross-project-index-v1',
        readOnly: true,
        writeAuthority: 'none',
        automaticWrite: false,
        computedAt: now,
        query: { projectId: null, hostId: null, provider: null, q: null, limit: 10 },
        limits: {
          maxWorkspaces: 32, maxEntriesPerWorkspace: 40, maxEntries: 120,
          maxSummaryChars: 200, maxKeywordChars: 100, maxIdChars: 100,
          maxProviderChars: 40, maxDocumentBytes: 65536,
        },
        boundaries: {
          userOnly: true, enabledHostsOnly: true, verifiedWorkspacesOnly: true,
          userHomeReads: false, arbitraryDirectoryTraversal: false,
          documentFullText: false, fileWrites: false, providerCalls: false,
        },
        sources: [],
        entries: [],
        totals: {
          workspacesPlanned: 0, workspacesScanned: 0, skipped: 0, errors: 0,
          entriesMatched: 0, entriesReturned: 0, truncated: false,
        },
      } as never,
      memoryQuery: '',
      memoryError: '',
      onQueryChange: () => {},
      onRefresh: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(memoryHtml, /data-testid="orchestrate-memory-search-btn"[^>]*>.*搜索/);
  assert.equal((memoryHtml.match(/前往设置管理记忆/g) ?? []).length, 1);

  const editorHtml = renderToStaticMarkup(
    React.createElement(DelegationPresetEditor, {
      userId: 'u1',
      hosts: [host],
      mode: 'edit',
      preset: null,
      onClose: () => {},
      onSaved: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(editorHtml, /data-testid="delegation-preset-validation-hint"/);
});

test('Item 12: Nodes dual-GPU grid, stripped GPU prefix, full-width pairing, collapsed disclosures, shortId', () => {
  setLocale('zh-CN');
  const gpus = [
    { index: 0, name: 'NVIDIA GeForce RTX 4090', percent: 45, memoryUsedBytes: 10e9, memoryTotalBytes: 24e9, source: 'nvidia-smi' as const },
    { index: 1, name: 'AMD Radeon RX 7900 XTX', percent: 25, memoryUsedBytes: 8e9, memoryTotalBytes: 24e9, source: 'rocm-smi' as const },
  ];
  const gpuHtml = renderToStaticMarkup(
    React.createElement(HostCardMetrics, {
      sample: {
        status: 'fresh', sampledAt: Date.now(), expiresAt: Date.now() + 10_000,
        cpuPercent: 10, load1: 0.5, cpuCount: 8, cpuModel: 'Intel',
        memory: null, disk: null, gpu: gpus[0]!, gpus, network: null, swap: null,
        uptimeSec: 100, error: null,
      },
      metrics: TELEMETRY_DEFAULT_METRICS,
    }),
  );
  assert.match(gpuHtml, /data-gpu-layout="grid"/);
  assert.match(gpuHtml, />RTX 4090</);
  assert.match(gpuHtml, />RX 7900 XTX</);
  assert.match(gpuHtml, /title="NVIDIA GeForce RTX 4090"/);

  const nodesHtml = renderToStaticMarkup(
    React.createElement(NodesRemoteView, {
      user: { id: 'u1', username: 'admin', role: 'admin' },
      hosts: [host],
      services: [],
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onSetHostEnabled: async (h) => h,
      onOpenServiceTab: () => {},
      onOpenServices: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.doesNotMatch(nodesHtml, /activity-canvas-grid--two/);
  assert.match(nodesHtml, /<details[^>]*data-testid="nodes-profiles-disclosure"/);

  const longId = 'device-uuid-1234567890-abcdef';
  const slotsHtml = renderToStaticMarkup(
    React.createElement(NodesDeviceSlotsList, {
      isAdmin: true,
      hosts: [host],
      requests: [
        { id: 'r1', keyFingerprint: 'fp-1234567890abcdef', status: 'pending', submittedAt: Date.now(), requestedScope: [] },
      ] as never,
      devices: [
        { id: longId, displayLabel: '', keyFingerprint: 'fp', status: 'active', createdAt: 1, updatedAt: 1, grants: [] },
      ] as never,
      registryBusy: false,
      onApprove: () => {},
      onDeny: () => {},
      onRevoke: () => {},
    }),
  );
  assert.match(slotsHtml, /device-uuid-/);
  assert.doesNotMatch(slotsHtml, />device-uuid-1234567890-abcdef</);

  const secretHtml = renderToStaticMarkup(
    React.createElement(NodesSecretBundlesSection, {
      user: { id: 'u1', username: 'admin', role: 'admin' },
      hosts: [host],
      profiles: [],
      initialBundles: [],
      initialDevices: [],
      initialAudit: [],
      loopbackSupported: false,
    }),
  );
  assert.match(secretHtml, /<details[^>]*data-testid="wp11-secret-audit"/);
  assert.doesNotMatch(secretHtml, /<details[^>]*open[^>]*data-testid="wp11-secret-audit"/);

  const agentCardsHtml = renderToStaticMarkup(
    React.createElement(SecretBundleAgentCards, {
      selectedAgent: 'codex',
      bundles: [],
      activeDevices: [
        { id: longId, displayLabel: '', keyFingerprint: 'fp', status: 'active', createdAt: 1, updatedAt: 1, grants: [] },
      ] as never,
      canUseLoopback: false,
      onSelectAgent: () => {},
      onSyncAgent: () => {},
    }),
  );
  assert.doesNotMatch(agentCardsHtml, />device-uuid-1234567890-abcdef</);
});
