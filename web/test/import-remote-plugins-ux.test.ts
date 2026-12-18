import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { setLocale } from '../src/i18n/store';
import '../src/i18n/dialogCatalogs';
import '../src/i18n/wp11SyncCatalogs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import type {
  CollabTimelineResponse,
  Host,
  PluginCatalogEntry,
  PluginManifestSummary,
  PluginsDiscoveryResponse,
  User,
} from '../src/lib/api';
import type { ProjectImportHostGroup } from '../src/lib/projectImport';
import {
  consumePendingSettingsGroup,
  setPendingSettingsGroup,
} from '../src/views/settings/view';

Object.assign(globalThis, { React });

const {
  ProjectImportDialog,
  applyImportBulkSelection,
  filterImportHostGroups,
} = await import('../src/views/ProjectImportDialog');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');
const { NodesProfilesSection } = await import('../src/views/nodes/NodesProfilesSection');
const { NodesSecretBundlesSection } = await import(
  '../src/views/nodes/NodesSecretBundlesSection'
);
const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const { ExtensionsSlotView } = await import('../src/views/shell/ExtensionsSlotView');
const { CollabRoomPanel } = await import('../src/views/shell/CollabRoomPanel');

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrcRoot = path.resolve(here, '../src');

const ADMIN_USER: User = { id: 'u-129', username: 'owner', role: 'admin' };
const SAMPLE_HOST: Host = {
  id: 'host-1',
  name: 'Dev Box',
  kind: 'ssh',
  enabled: true,
  status: 'online',
  lastSeenAt: 1_700_000_000_000,
  error: null,
  serverVersion: '0.1.57',
};

const IMPORT_GROUPS: ProjectImportHostGroup[] = [
  {
    hostId: 'host-1',
    hostName: 'Dev Box',
    status: 'online',
    warnings: [],
    candidates: [
      {
        key: 'host-1:/work/alpha',
        hostId: 'host-1',
        hostName: 'Dev Box',
        cwd: '/work/alpha',
        name: 'Alpha API',
        nativeProjectId: 'p-1',
        state: 'new',
        registeredWorkspaceId: null,
        logicalProjectId: null,
        sessionCount: 3,
      },
      {
        key: 'host-1:/work/beta',
        hostId: 'host-1',
        hostName: 'Dev Box',
        cwd: '/work/beta',
        name: 'Beta Web',
        nativeProjectId: 'p-2',
        state: 'registered-unassigned',
        registeredWorkspaceId: 'ws-2',
        logicalProjectId: null,
        sessionCount: 1,
      },
      {
        key: 'host-1:/work/locked',
        hostId: 'host-1',
        hostName: 'Dev Box',
        cwd: '/work/locked',
        name: 'Already Imported',
        nativeProjectId: 'p-3',
        state: 'imported',
        registeredWorkspaceId: 'ws-3',
        logicalProjectId: 'lp-1',
        sessionCount: 2,
      },
      {
        key: 'host-1:/work/partial',
        hostId: 'host-1',
        hostName: 'Dev Box',
        cwd: '/work/partial',
        name: 'Partial Split',
        nativeProjectId: 'p-4',
        state: 'partially-imported',
        registeredWorkspaceId: null,
        logicalProjectId: null,
        sessionCount: 0,
      },
    ],
  },
  {
    hostId: 'host-2',
    hostName: 'GPU Node',
    status: 'online',
    warnings: [],
    candidates: [
      {
        key: 'host-2:/srv/gamma',
        hostId: 'host-2',
        hostName: 'GPU Node',
        cwd: '/srv/gamma',
        name: 'Gamma Trainer',
        nativeProjectId: 'p-5',
        state: 'new',
        registeredWorkspaceId: null,
        logicalProjectId: null,
        sessionCount: 4,
      },
    ],
  },
];

const ALL_EIGHT_STARTER_IDS = [
  'incident-runbook',
  'pr-review-prompts',
  'release-checklist',
  'swarm-ops-hud',
  'superpowers-tdd',
  'pair-coding-presets',
  'three-file-planning',
  'security-audit-pack',
] as const;

const EIGHT_STARTER_CATALOG: PluginCatalogEntry[] = ALL_EIGHT_STARTER_IDS.map((id, idx) => ({
  id,
  version: '1.0.0',
  displayName: `English ${id}`,
  description: `English description for ${id}`,
  entrySlot: id === 'swarm-ops-hud' ? 'collab' : 'extensions',
  capabilities:
    idx % 2 === 0
      ? ['readonly-panel', 'prompt-templates', 'links-group']
      : ['workflow-presets', 'status-widgets', 'quick-action'],
  installed: idx === 0,
  manifest: { schemaVersion: 'sovrel-plugin-v2', id },
}));

const INSTALLED_STARTER_PLUGINS: PluginManifestSummary[] = [
  {
    schemaVersion: 'sovrel-plugin-v2',
    id: 'incident-runbook',
    version: '1.0.0',
    displayName: 'Incident Runbook',
    description: 'On-call incident triage guidance.',
    entrySlot: 'extensions',
    capabilities: ['readonly-panel', 'links-group', 'quick-action'],
    panelSummary: 'English panel summary',
    externalUrl: null,
    externalLabel: null,
    quickAction: 'open-nodes',
    quickActionLabel: 'Inspect Hosts & Nodes',
    dirName: 'incident-runbook',
  },
  {
    schemaVersion: 'sovrel-plugin-v2',
    id: 'swarm-ops-hud',
    version: '1.0.0',
    displayName: 'Swarm Ops HUD',
    description: 'Collab widgets.',
    entrySlot: 'collab',
    capabilities: ['readonly-panel', 'status-widgets', 'quick-action'],
    panelSummary: 'English swarm panel',
    externalUrl: null,
    externalLabel: null,
    quickAction: 'open-workers',
    quickActionLabel: 'Open Worker Queue',
    statusWidgets: [
      {
        id: 'collab-swarm-summary',
        title: 'Swarm Activity Summary',
        source: 'swarm-summary',
        subtitle: 'Active members',
      },
    ],
    dirName: 'swarm-ops-hud',
  },
];

test('#4 ProjectImportDialog bulk selection and search filter skip locked candidates and preserve hidden selection', () => {
  const allCandidates = IMPORT_GROUPS.flatMap((g) => g.candidates);

  // Select all selects only selectable (new + registered-unassigned), skipping imported & partially-imported
  const selectedAll = applyImportBulkSelection(new Set(), allCandidates, 'all');
  assert.deepEqual(
    [...selectedAll].sort(),
    ['host-1:/work/alpha', 'host-1:/work/beta', 'host-2:/srv/gamma'],
  );

  // Filter by keyword "alpha" -> only Alpha API visible
  const filteredAlpha = filterImportHostGroups(IMPORT_GROUPS, 'alpha');
  assert.equal(filteredAlpha.length, 1);
  assert.deepEqual(
    filteredAlpha[0]!.candidates.map((c) => c.key),
    ['host-1:/work/alpha'],
  );

  // Deselect visible ("alpha") preserves hidden selected items (beta, gamma)
  const afterNoneFiltered = applyImportBulkSelection(
    selectedAll,
    filteredAlpha.flatMap((g) => g.candidates),
    'none',
  );
  assert.deepEqual([...afterNoneFiltered].sort(), ['host-1:/work/beta', 'host-2:/srv/gamma']);

  // Invert on Dev Box only flips Alpha (off -> on) and Beta (on -> off), keeps Gamma untouched, ignores locked
  const devBoxGroups = filterImportHostGroups(IMPORT_GROUPS, 'Dev Box');
  const devBoxCandidates = devBoxGroups.flatMap((g) => g.candidates);
  const afterInvert = applyImportBulkSelection(afterNoneFiltered, devBoxCandidates, 'invert');
  assert.deepEqual([...afterInvert].sort(), ['host-1:/work/alpha', 'host-2:/srv/gamma']);
  assert.equal(afterInvert.has('host-1:/work/locked'), false);
  assert.equal(afterInvert.has('host-1:/work/partial'), false);

  // Search by path substring works
  const byPath = filterImportHostGroups(IMPORT_GROUPS, '/srv/gamma');
  assert.equal(byPath.length, 1);
  assert.equal(byPath[0]!.hostId, 'host-2');

  // SSR render in zh-CN shows toolbar, buttons, live counter, and empty-search state
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(ProjectImportDialog, {
      hosts: [SAMPLE_HOST],
      logicalProjects: [],
      onClose: () => {},
      onImported: () => {},
      initialGroups: IMPORT_GROUPS,
    }),
  );
  assert.match(html, /data-testid="project-import-toolbar"/);
  assert.match(html, /data-testid="project-import-search"/);
  assert.match(html, /全选/);
  assert.match(html, /全不选/);
  assert.match(html, /反选/);
  assert.match(html, /已选 3 \/ 可选 3/);

  const noMatchHtml = renderToStaticMarkup(
    createElement(ProjectImportDialog, {
      hosts: [SAMPLE_HOST],
      logicalProjects: [],
      onClose: () => {},
      onImported: () => {},
      initialGroups: IMPORT_GROUPS,
      initialQuery: 'nonexistent-repo-xyz',
    }),
  );
  assert.match(noMatchHtml, /data-testid="project-import-no-matches"/);
  assert.match(noMatchHtml, /当前可见 0 \/ 0/);
});

test('#5 pending settings group navigates SettingsDrawer directly to Devices & Pairing and consumes once', () => {
  configureDesktopBridge(createBrowserDesktopBridge());
  assert.equal(consumePendingSettingsGroup(), null);

  setPendingSettingsGroup('devices');
  setLocale('zh-CN');
  const devicesHtml = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: ADMIN_USER,
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => SAMPLE_HOST,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
    }),
  );
  assert.match(devicesHtml, /data-settings-section="device-pairing"/);
  assert.doesNotMatch(devicesHtml, /data-settings-section="hosts"/);

  // Consumed once: subsequent mount returns to default group (hosts)
  assert.equal(consumePendingSettingsGroup(), null);
  const defaultHtml = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: ADMIN_USER,
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => SAMPLE_HOST,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
    }),
  );
  assert.match(defaultHtml, /data-settings-section="hosts"/);
});

test('#5 and #5.1 NodesRemoteView shows plain-language Web Mapping intro and collapses technical details in <details>', () => {
  setLocale('zh-CN');
  const remoteHtml = renderToStaticMarkup(
    createElement(NodesRemoteView, {
      user: ADMIN_USER,
      hosts: [SAMPLE_HOST],
      services: [],
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onSetHostEnabled: async () => SAMPLE_HOST,
      onOpenServiceTab: () => {},
      onOpenServices: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(remoteHtml, /data-testid="nodes-open-security-settings"/);
  assert.match(remoteHtml, /data-testid="nodes-web-services-intro"/);
  assert.match(remoteHtml, /localhost:3000/);
  assert.match(remoteHtml, /SSH 端口转发/);
  assert.match(remoteHtml, /手机扫码 \/ 配对远程控制/);

  const profilesHtml = renderToStaticMarkup(
    createElement(NodesProfilesSection, {
      hosts: [SAMPLE_HOST],
      initialProfiles: [],
    }),
  );
  assert.match(profilesHtml, /跨设备配置模板/);
  assert.match(profilesHtml, /data-testid="wp11-profiles-intro"/);
  assert.match(profilesHtml, /<details[^>]*data-testid="wp11-profiles-tech-details"/);
  assert.doesNotMatch(
    profilesHtml,
    /<details[^>]*open[^>]*data-testid="wp11-profiles-tech-details"/,
  );
  assert.match(profilesHtml, /查看技术与安全边界详情/);

  const secretsHtml = renderToStaticMarkup(
    createElement(NodesSecretBundlesSection, {
      user: ADMIN_USER,
      hosts: [SAMPLE_HOST],
      profiles: [],
      initialBundles: [],
      initialDevices: [],
      initialAudit: [],
      loopbackSupported: false,
    }),
  );
  assert.match(secretsHtml, /跨设备安全同步凭据（端到端加密）/);
  assert.match(secretsHtml, /data-testid="wp11-secrets-intro"/);
  assert.match(secretsHtml, /<details[^>]*data-testid="wp11-secret-policy"/);
  assert.doesNotMatch(secretsHtml, /<details[^>]*open[^>]*data-testid="wp11-secret-policy"/);
  assert.match(secretsHtml, /查看技术与加密详情/);
});

test('#6 Plugins page localizes all 8 starter packages in zh-CN and fixes truncated studio button', () => {
  const discovery: PluginsDiscoveryResponse = {
    schemaVersion: 'sovrel-plugin-v2',
    supportedSchemas: ['sovrel-plugin-v1', 'sovrel-plugin-v2'],
    plugins: INSTALLED_STARTER_PLUGINS,
    diagnostics: [],
    catalog: EIGHT_STARTER_CATALOG,
    scannedAt: 1_700_000_000_000,
  };

  setLocale('zh-CN');
  const catalogHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: ADMIN_USER,
      hosts: [SAMPLE_HOST],
      initialTab: 'catalog',
      initialDiscovery: discovery,
      autoLoad: false,
    }),
  );

  // Fixed button text: 编辑模板 (never 载入工作室 / 载入工作)
  assert.match(catalogHtml, /编辑模板/);
  assert.doesNotMatch(catalogHtml, /载入工作室/);

  // All 8 built-in starter packages have localized Chinese titles
  for (const expectedName of [
    '故障应急手册',
    '代码审查提示词包',
    '发版核查清单',
    '多 Agent 协作总览',
    'TDD 工程纪律套件',
    '结对编程角色预设',
    '三文件持久化规划法',
    '安全审计工具包',
  ]) {
    assert.match(catalogHtml, new RegExp(expectedName));
  }
  assert.match(catalogHtml, /只读卡片/);
  assert.match(catalogHtml, /提示词模板/);
  assert.match(catalogHtml, /编排预设/);
  assert.match(catalogHtml, /状态卡片/);
  assert.match(catalogHtml, /外链导航组/);

  // Installed tab & CollabRoom also localize starter plugin titles, quick actions & status chips
  const installedHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: ADMIN_USER,
      hosts: [SAMPLE_HOST],
      initialTab: 'plugins',
      initialDiscovery: discovery,
      autoLoad: false,
    }),
  );
  assert.match(installedHtml, /故障应急手册/);
  assert.match(installedHtml, /打开远程与监控/);

  const timeline: CollabTimelineResponse = {
    schemaVersion: 'sovrel-collab-timeline-v1',
    readOnly: true,
    order: 'desc',
    limit: 50,
    totalMatched: 1,
    truncated: false,
    counts: { all: 1, 'agy-swarm': 1, 'codex-worker': 0, delegation: 0 },
    generatedAt: 1_700_000_000_000,
    items: [
      {
        id: 'e-1',
        source: 'agy-swarm',
        timestamp: 1_700_000_000_000,
        hostId: 'host-1',
        hostName: 'Dev Box',
        sessionId: 's-1',
        actor: 'coordinator',
        title: 'Task',
        summary: 'Summary',
        status: 'succeeded',
        seq: 1,
        mentions: [],
        changedFilesCount: null,
        tokensUsed: null,
        delegationId: null,
        executionId: null,
        truncated: false,
      },
    ],
  };
  const collabHtml = renderToStaticMarkup(
    createElement(CollabRoomPanel, {
      hosts: [SAMPLE_HOST],
      collabPlugins: [INSTALLED_STARTER_PLUGINS[1]!],
      initialTimeline: timeline,
      autoLoad: false,
    }),
  );
  assert.match(collabHtml, /多 Agent 协作总览/);
  assert.match(collabHtml, /已完成/);

  // en-US catalog keeps English titles and "Edit in Studio"
  setLocale('en-US');
  const enCatalogHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: ADMIN_USER,
      hosts: [SAMPLE_HOST],
      initialTab: 'catalog',
      initialDiscovery: discovery,
      autoLoad: false,
    }),
  );
  assert.match(enCatalogHtml, /Edit in Studio/);
  assert.match(enCatalogHtml, /Incident Runbook/);
  assert.match(enCatalogHtml, /Security Audit Pack/);

  // CSS guard: card footer buttons must enforce white-space: nowrap
  const pluginCss = fs.readFileSync(
    path.join(webSrcRoot, 'styles/components/35-plugins-collab.css'),
    'utf8',
  );
  assert.match(pluginCss, /\.plugin-manifest-card__foot\s+\.button[\s\S]*white-space:\s*nowrap/);
  setLocale('zh-CN');
});
