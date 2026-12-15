import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import {
  api,
  configureHubClient,
  createHubClient,
  PLUGIN_SCHEMA_V1,
  PLUGIN_SCHEMA_V2,
  type CollabTimelineResponse,
  type Host,
  type PluginCatalogEntry,
  type PluginManifestSummary,
  type PluginsDiscoveryResponse,
  type PluginWorkflowPreset,
} from '../src/lib/api';
import {
  aggregatePluginContributions,
  countPluginContributions,
  createManifestTemplateSkeleton,
  createPluginEcosystemStore,
  filterPromptTemplates,
  filterStatusWidgetsBySlot,
  formatWorkflowPresetPrompt,
  insertPromptTemplateIntoDraft,
  normalizePluginTargetProvider,
  promptTemplateCategories,
} from '../src/lib/pluginContributions';

setLocale('en-US');
Object.assign(globalThis, { React });

const { BUILT_IN_ACTIVITIES } = await import(
  '../src/views/shell/activityRegistry'
);
const { ExtensionsSlotView } = await import(
  '../src/views/shell/ExtensionsSlotView'
);
const { CollabRoomPanel } = await import('../src/views/shell/CollabRoomPanel');
const { Composer } = await import('../src/components/Composer');
const { PromptTemplatesPopover } = await import(
  '../src/components/composer/PromptTemplatesPopover'
);
const { OrchestrateView } = await import(
  '../src/views/orchestrate/OrchestrateView'
);
const { WorkflowPresetsCard } = await import(
  '../src/views/orchestrate/WorkflowPresetsCard'
);
const { DelegationComposeDialog } = await import(
  '../src/views/DelegationComposeDialog'
);

const sampleHost: Host = {
  id: 'host-local',
  name: 'Local Dev',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1_700_000_000_000,
  error: null,
  serverVersion: null,
  providers: [{ id: 'codex', available: true }],
};

const samplePlugins: PluginManifestSummary[] = [
  {
    schemaVersion: PLUGIN_SCHEMA_V1,
    id: 'legacy-v1-panel',
    version: '1.0.0',
    displayName: 'Legacy V1 Panel',
    description: 'Backward compatible v1 manifest.',
    entrySlot: 'extensions',
    capabilities: ['readonly-panel'],
    panelSummary: 'Still works on v2.',
    externalUrl: null,
    externalLabel: null,
    quickAction: null,
    quickActionLabel: null,
    dirName: 'legacy-v1-panel',
  },
  {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: 'pr-review-prompts',
    version: '2.0.0',
    displayName: 'PR Review Prompts',
    description: 'Curated review templates for Composer.',
    entrySlot: 'extensions',
    capabilities: ['prompt-templates', 'links-group'],
    panelSummary: null,
    externalUrl: null,
    externalLabel: null,
    quickAction: null,
    quickActionLabel: null,
    promptTemplates: [
      {
        id: 'security-audit',
        title: 'Security Audit',
        description: 'Check auth, CSRF, and path boundaries.',
        category: 'security',
        prompt: 'Audit this diff for CSRF, path traversal, and secret leaks.',
        targetProvider: 'any',
      },
      {
        id: 'codex-refactor',
        title: 'Codex Small Refactor',
        description: 'Refactor helper safely.',
        category: 'refactor',
        prompt: 'Refactor the selected helper without changing public exports.',
        targetProvider: 'codex',
      },
      {
        id: 'claude-plan',
        title: 'Claude Architecture Plan',
        description: 'Draft an ADR outline.',
        category: 'planning',
        prompt: 'Draft a concise ADR outlining trade-offs.',
        targetProvider: 'claude',
      },
    ],
    workflowPresets: [],
    statusWidgets: [],
    links: [
      {
        label: 'Security Policy',
        url: 'https://docs.example.com/security',
        description: 'Safe HTTPS link',
      },
      {
        label: 'Blocked XSS Link',
        url: 'javascript:alert(1)',
        description: 'Must be filtered out',
      },
      {
        label: 'Blocked HTTP Link',
        url: 'http://insecure.example.com',
        description: 'Must be filtered out',
      },
    ],
    dirName: 'pr-review-prompts',
  },
  {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: 'release-checklist',
    version: '2.1.0',
    displayName: 'Release Checklist',
    description: 'Delegation presets and release status widgets.',
    entrySlot: 'extensions',
    capabilities: ['workflow-presets', 'status-widgets', 'quick-action'],
    panelSummary: null,
    externalUrl: null,
    externalLabel: null,
    quickAction: 'open-orchestrate',
    quickActionLabel: 'Open Orchestrate',
    promptTemplates: [],
    workflowPresets: [
      {
        id: 'pre-release-qa',
        title: 'Pre-Release QA Gate',
        description: 'Verify build, tests, and changelog before tagging.',
        role: 'Release Verifier',
        instructions: 'Run full test suite and inspect git diff for regressions.',
        suggestedChecks: ['npm run typecheck', 'npm test', 'npm run check:i18n'],
      },
    ],
    statusWidgets: [
      {
        id: 'release-approvals',
        title: 'Pending Release Approvals',
        source: 'pending-approvals',
        subtitle: 'Human sign-off queue',
      },
    ],
    links: [],
    dirName: 'release-checklist',
  },
  {
    schemaVersion: PLUGIN_SCHEMA_V2,
    id: 'swarm-ops-hud',
    version: '2.0.0',
    displayName: 'Swarm Ops HUD',
    description: 'Read-only swarm and host health widgets for CollabRoom.',
    entrySlot: 'collab',
    capabilities: ['status-widgets', 'readonly-panel'],
    panelSummary: 'Strictly read-only multi-host situational awareness.',
    externalUrl: null,
    externalLabel: null,
    quickAction: null,
    quickActionLabel: null,
    promptTemplates: [],
    workflowPresets: [],
    statusWidgets: [
      {
        id: 'hud-hosts',
        title: 'Fleet Health',
        source: 'host-health',
        subtitle: 'Configured nodes',
      },
      {
        id: 'hud-swarm',
        title: 'Swarm Pulse',
        source: 'swarm-summary',
        subtitle: 'Latest board activity',
      },
      {
        id: 'hud-delegations',
        title: 'Delegation Queue',
        source: 'recent-delegations',
        subtitle: 'Plan lifecycle',
      },
    ],
    links: [],
    dirName: 'swarm-ops-hud',
  },
];

const starterCatalog: PluginCatalogEntry[] = [
  {
    id: 'incident-runbook',
    version: '2.0.0',
    displayName: 'Incident Runbook',
    description: 'Runbook panel and HTTPS links.',
    entrySlot: 'extensions',
    capabilities: ['readonly-panel', 'links-group', 'quick-action'],
    installed: false,
    manifest: { schemaVersion: PLUGIN_SCHEMA_V2, id: 'incident-runbook' },
  },
  {
    id: 'pr-review-prompts',
    version: '2.0.0',
    displayName: 'PR Review Prompts',
    description: 'Prompt templates for Composer.',
    entrySlot: 'extensions',
    capabilities: ['prompt-templates'],
    installed: true,
    manifest: { schemaVersion: PLUGIN_SCHEMA_V2, id: 'pr-review-prompts' },
  },
  {
    id: 'release-checklist',
    version: '2.1.0',
    displayName: 'Release Checklist',
    description: 'Workflow presets and status widgets.',
    entrySlot: 'extensions',
    capabilities: ['workflow-presets', 'status-widgets', 'quick-action'],
    installed: true,
    manifest: { schemaVersion: PLUGIN_SCHEMA_V2, id: 'release-checklist' },
  },
  {
    id: 'swarm-ops-hud',
    version: '2.0.0',
    displayName: 'Swarm Ops HUD',
    description: 'CollabRoom read-only widgets.',
    entrySlot: 'collab',
    capabilities: ['status-widgets', 'quick-action', 'readonly-panel'],
    installed: true,
    manifest: { schemaVersion: PLUGIN_SCHEMA_V2, id: 'swarm-ops-hud' },
  },
];

const v2Discovery: PluginsDiscoveryResponse = {
  schemaVersion: PLUGIN_SCHEMA_V2,
  supportedSchemas: [PLUGIN_SCHEMA_V1, PLUGIN_SCHEMA_V2],
  plugins: samplePlugins,
  diagnostics: [
    {
      dirName: 'broken-v1',
      code: 'v2_feature_requires_v2_schema',
      detail: 'promptTemplates requires sovrel-plugin-v2',
    },
  ],
  catalog: starterCatalog,
  scannedAt: 1_700_000_500_000,
};

const sampleTimeline: CollabTimelineResponse = {
  schemaVersion: 'sovrel-collab-timeline-v1',
  readOnly: true,
  order: 'desc',
  limit: 100,
  totalMatched: 2,
  truncated: false,
  counts: {
    all: 2,
    'agy-swarm': 1,
    'codex-worker': 0,
    delegation: 1,
  },
  generatedAt: 1_700_000_500_000,
  items: [
    {
      id: 'agy-swarm:s1:275',
      source: 'agy-swarm',
      timestamp: 1_700_000_490_000,
      hostId: 'host-local',
      hostName: 'Local Dev',
      sessionId: 'agy:s1',
      actor: 'coordinator',
      title: 'Wave 7 kickoff',
      summary: 'Assigned #87 to @w7-plugins-web',
      status: 'brief',
      seq: 275,
      mentions: ['w7-plugins-web'],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: null,
      executionId: null,
      truncated: false,
    },
    {
      id: 'delegation:plan:d1',
      source: 'delegation',
      timestamp: 1_700_000_480_000,
      hostId: 'host-local',
      hostName: 'Local Dev',
      sessionId: null,
      actor: 'Planner',
      title: 'Pre-Release QA Gate',
      summary: 'Waiting human dispatch confirmation',
      status: 'confirmed',
      seq: null,
      mentions: [],
      changedFilesCount: null,
      tokensUsed: null,
      delegationId: 'd1',
      executionId: null,
      truncated: false,
    },
  ],
};

test('aggregatePluginContributions merges enabled v1/v2 manifests, strips disabled plugins and unsafe URLs', () => {
  const allEnabled = aggregatePluginContributions(samplePlugins, {});
  assert.equal(allEnabled.promptTemplates.length, 3);
  assert.equal(allEnabled.workflowPresets.length, 1);
  assert.equal(allEnabled.statusWidgets.length, 4);
  assert.equal(allEnabled.links.length, 1);
  assert.equal(allEnabled.links[0]?.url, 'https://docs.example.com/security');

  const disabledOne = aggregatePluginContributions(samplePlugins, {
    'pr-review-prompts': false,
    'swarm-ops-hud': false,
  });
  assert.equal(disabledOne.promptTemplates.length, 0);
  assert.equal(disabledOne.links.length, 0);
  assert.equal(disabledOne.workflowPresets.length, 1);
  assert.equal(disabledOne.statusWidgets.length, 1);
  assert.equal(disabledOne.statusWidgets[0]?.pluginId, 'release-checklist');

  assert.equal(filterStatusWidgetsBySlot(allEnabled.statusWidgets, 'collab').length, 3);
  assert.equal(filterStatusWidgetsBySlot(allEnabled.statusWidgets, 'extensions').length, 1);
  assert.equal(countPluginContributions(samplePlugins[0]!).total, 0);
  assert.equal(countPluginContributions(samplePlugins[1]!).templates, 3);
});

test('prompt template filtering, draft insertion, and workflow preset formatting obey draft-only semantics', () => {
  const { promptTemplates, workflowPresets } = aggregatePluginContributions(
    samplePlugins,
    {},
  );

  assert.equal(normalizePluginTargetProvider('claude-code'), 'claude');
  assert.equal(normalizePluginTargetProvider('codex'), 'codex');
  assert.equal(normalizePluginTargetProvider('agy'), 'agy');
  assert.equal(normalizePluginTargetProvider(null), 'any');

  const codexTemplates = filterPromptTemplates(promptTemplates, {
    provider: 'codex',
  });
  assert.deepEqual(
    codexTemplates.map((item) => item.id),
    ['security-audit', 'codex-refactor'],
  );

  const claudeTemplates = filterPromptTemplates(promptTemplates, {
    provider: 'claude-code',
  });
  assert.deepEqual(
    claudeTemplates.map((item) => item.id),
    ['security-audit', 'claude-plan'],
  );

  assert.deepEqual(promptTemplateCategories(promptTemplates), [
    'planning',
    'refactor',
    'security',
  ]);

  const queryHit = filterPromptTemplates(promptTemplates, { query: 'csrf' });
  assert.deepEqual(
    queryHit.map((item) => item.id),
    ['security-audit'],
  );

  assert.equal(
    insertPromptTemplateIntoDraft('', '  Check tests.  '),
    'Check tests.',
  );
  assert.equal(
    insertPromptTemplateIntoDraft('Existing note  ', 'Check tests.'),
    'Existing note\n\nCheck tests.',
  );

  const formatted = formatWorkflowPresetPrompt(workflowPresets[0]!);
  assert.match(formatted, /\[Role: Release Verifier\]/);
  assert.match(formatted, /Run full test suite/);
  assert.match(formatted, /- npm run check:i18n/);

  const skeleton = createManifestTemplateSkeleton('demo-helper');
  assert.equal(skeleton.schemaVersion, PLUGIN_SCHEMA_V2);
  assert.equal(skeleton.id, 'demo-helper');
});

test('pluginEcosystemStore notifies subscribers when discovery or enabled prefs change', () => {
  const store = createPluginEcosystemStore();
  let notifications = 0;
  const unsub = store.subscribe(() => {
    notifications += 1;
  });

  store.syncUser('user-w7');
  store.setDiscovery(v2Discovery);
  assert.equal(store.getSnapshot().contributions.promptTemplates.length, 3);

  store.togglePlugin('pr-review-prompts', false);
  assert.equal(store.getSnapshot().contributions.promptTemplates.length, 0);

  store.togglePlugin('pr-review-prompts', true);
  assert.equal(store.getSnapshot().contributions.promptTemplates.length, 3);

  store.reset();
  assert.equal(store.getSnapshot().discovery, null);
  assert.equal(store.getSnapshot().contributions.promptTemplates.length, 0);
  assert.ok(notifications >= 4);
  unsub();
});

test('pluginsApi sends ADR 0027 requests for validatePlugin, installPlugin, and uninstallPlugin', async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? init.body : undefined;
        calls.push({ url, method, body });
        if (url === '/api/plugins/validate') {
          return new Response(
            JSON.stringify({ valid: true, plugin: samplePlugins[1], errors: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url === '/api/plugins/install') {
          return new Response(
            JSON.stringify({ plugin: samplePlugins[1], overwritten: false }),
            { status: 201, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ deleted: true, id: 'pr-review-prompts' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    }),
  );

  try {
    const validated = await api.validatePlugin({
      schemaVersion: PLUGIN_SCHEMA_V2,
      id: 'pr-review-prompts',
    });
    assert.equal(validated.valid, true);

    const installed = await api.installPlugin({
      catalogId: 'pr-review-prompts',
      overwrite: false,
    });
    assert.equal(installed.overwritten, false);

    const deleted = await api.uninstallPlugin('pr-review-prompts');
    assert.equal(deleted.deleted, true);

    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        'POST /api/plugins/validate',
        'POST /api/plugins/install',
        'DELETE /api/plugins/pr-review-prompts',
      ],
    );
    assert.match(calls[0]!.body ?? '', /"manifest"/);
    assert.match(calls[1]!.body ?? '', /"catalogId":"pr-review-prompts"/);
  } finally {
    configureHubClient(createHubClient());
  }
});

test('ExtensionsSlotView renders 3 tabs: Installed (with v2 details & uninstall), Catalog & Studio, and CollabRoom', () => {
  setLocale('en-US');

  const installedHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: { id: 'u-w7', username: 'alice', role: 'member' },
      hosts: [sampleHost],
      initialTab: 'plugins',
      initialDiscovery: v2Discovery,
      autoLoad: false,
    }),
  );
  assert.match(installedHtml, /data-extensions-tab-button="plugins"/);
  assert.match(installedHtml, /data-extensions-tab-button="catalog"/);
  assert.match(installedHtml, /data-extensions-tab-button="collab"/);
  assert.match(installedHtml, /PR Review Prompts/);
  assert.match(installedHtml, /data-plugin-uninstall="pr-review-prompts"/);
  assert.match(installedHtml, /href="https:\/\/docs\.example\.com\/security"/);
  assert.doesNotMatch(installedHtml, /javascript:alert/);
  assert.doesNotMatch(installedHtml, /http:\/\/insecure\.example\.com/);
  assert.match(installedHtml, /v2_feature_requires_v2_schema/);
  assert.match(installedHtml, /ADR 0027/);

  const catalogHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: { id: 'u-w7', username: 'alice', role: 'member' },
      hosts: [sampleHost],
      initialTab: 'catalog',
      initialDiscovery: v2Discovery,
      autoLoad: false,
    }),
  );
  assert.match(catalogHtml, /data-testid="plugin-starter-catalog"/);
  assert.match(catalogHtml, /data-catalog-id="incident-runbook"/);
  assert.match(catalogHtml, /data-catalog-id="pr-review-prompts"/);
  assert.match(catalogHtml, /data-catalog-id="release-checklist"/);
  assert.match(catalogHtml, /data-catalog-id="swarm-ops-hud"/);
  assert.match(catalogHtml, /data-testid="plugin-manifest-studio"/);
  assert.match(catalogHtml, /data-testid="plugin-studio-validate"/);
  assert.match(catalogHtml, /disabled=""[^>]*data-testid="plugin-studio-install"/);

  const collabHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: BUILT_IN_ACTIVITIES,
      onSelectActivity: () => {},
      user: { id: 'u-w7', username: 'alice', role: 'member' },
      hosts: [sampleHost],
      initialTab: 'collab',
      initialDiscovery: v2Discovery,
      initialTimeline: sampleTimeline,
      initialWidgetProjection: {
        pendingApprovalsCount: 2,
        delegationsCount: 1,
        latestDelegationStatus: 'confirmed',
        swarmEventsCount: 1,
        latestSwarmSeq: 275,
        latestSwarmActor: 'coordinator',
      },
      autoLoad: false,
    }),
  );
  assert.match(collabHtml, /data-collab-readonly="true"/);
  assert.match(collabHtml, /data-testid="plugin-status-widgets"/);
  assert.match(collabHtml, /Fleet Health/);
  assert.match(collabHtml, /1\/1 online/);
  assert.match(collabHtml, /Swarm Pulse/);
  assert.match(collabHtml, /Latest #275 by coordinator/);
  assert.match(collabHtml, /Delegation Queue/);
  assert.equal(/<textarea\b/i.test(collabHtml), false);
  assert.equal(/<input\b/i.test(collabHtml), false);
  assert.equal(/<form\b/i.test(collabHtml), false);
});

test('Composer renders Templates trigger and PromptTemplatesPopover stays strictly draft-only', () => {
  setLocale('en-US');
  const { promptTemplates } = aggregatePluginContributions(samplePlugins, {});

  const withTemplatesHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-local',
      sessionId: 'sess-1',
      running: false,
      activeTurnId: null,
      provider: 'codex',
      promptTemplates,
    }),
  );
  assert.match(withTemplatesHtml, /data-testid="composer-templates-trigger"/);
  assert.match(withTemplatesHtml, /Templates/);
  assert.match(withTemplatesHtml, /data-testid="composer-input-reuse-trigger"/);
  assert.doesNotMatch(withTemplatesHtml, /data-testid="composer-input-reuse-popover"/);

  const withoutTemplatesHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-local',
      sessionId: 'sess-1',
      running: false,
      activeTurnId: null,
      provider: 'codex',
      promptTemplates: [],
    }),
  );
  assert.doesNotMatch(withoutTemplatesHtml, /composer-templates-trigger/);

  const popoverHtml = renderToStaticMarkup(
    createElement(PromptTemplatesPopover, {
      templates: promptTemplates,
      provider: 'codex',
      open: true,
      onClose: () => {},
      onInsertDraft: () => {},
    }),
  );
  assert.match(popoverHtml, /data-testid="composer-templates-popover"/);
  assert.match(popoverHtml, /Security Audit/);
  assert.match(popoverHtml, /Codex Small Refactor/);
  assert.doesNotMatch(popoverHtml, /Claude Architecture Plan/);
  assert.match(popoverHtml, /never auto-sends/i);
});

test('OrchestrateView displays workflow presets and DelegationComposeDialog prefills without auto-dispatching', () => {
  setLocale('en-US');
  const { workflowPresets } = aggregatePluginContributions(samplePlugins, {});

  const orchestrateHtml = renderToStaticMarkup(
    createElement(OrchestrateView, {
      hosts: [sampleHost],
      onOpenSession: () => {},
      onOpenTasks: () => {},
      onOpenInbox: () => {},
      onOpenDelegationCompose: () => {},
      onOpenDelegationReview: () => {},
      onOpenWorkerInspector: () => {},
      onOpenSettings: () => {},
      workflowPresets,
    }),
  );
  assert.match(orchestrateHtml, /data-testid="orchestrate-workflow-presets"/);
  assert.match(orchestrateHtml, /Pre-Release QA Gate/);
  assert.match(orchestrateHtml, /Prefill delegation/);
  assert.match(orchestrateHtml, /never auto-dispatches/i);

  const emptyPresetsHtml = renderToStaticMarkup(
    createElement(WorkflowPresetsCard, {
      presets: [],
      onApplyPreset: () => {},
    }),
  );
  assert.equal(emptyPresetsHtml, '');

  const preset: PluginWorkflowPreset = workflowPresets[0]!;
  const dialogHtml = renderToStaticMarkup(
    createElement(DelegationComposeDialog, {
      hosts: [sampleHost],
      workspaces: [],
      sessionHostId: 'host-local',
      sessionProviderId: 'codex',
      initialPreset: preset,
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.match(dialogHtml, /data-testid="delegation-preset-notice"/);
  assert.match(dialogHtml, /Pre-Release QA Gate/);
  assert.match(dialogHtml, /\[Role: Release Verifier\]/);
  assert.match(dialogHtml, /npm run check:i18n/);
});

test('CollabRoomPanel renders standalone status widgets while preserving zero input/textarea/form invariant', () => {
  setLocale('en-US');
  const { statusWidgets } = aggregatePluginContributions(samplePlugins, {});
  const collabWidgets = filterStatusWidgetsBySlot(statusWidgets, 'collab');

  const html = renderToStaticMarkup(
    createElement(CollabRoomPanel, {
      hosts: [sampleHost],
      collabWidgets,
      initialTimeline: sampleTimeline,
      autoLoad: false,
    }),
  );
  assert.match(html, /data-testid="plugin-status-widgets"/);
  assert.match(html, /data-widget-source="host-health"/);
  assert.match(html, /data-widget-source="swarm-summary"/);
  assert.match(html, /data-widget-source="recent-delegations"/);
  assert.equal(/<textarea\b/i.test(html), false);
  assert.equal(/<input\b/i.test(html), false);
  assert.equal(/<form\b/i.test(html), false);
});

test('all Wave 7 plugin web modules stay within strict line limits', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const webSrc = path.resolve(here, '../src');
  const files = [
    'lib/api/types/plugins.ts',
    'lib/api/plugins.ts',
    'lib/pluginContributions.ts',
    'views/shell/ExtensionsSlotView.tsx',
    'views/shell/CollabRoomPanel.tsx',
    'views/shell/extensions/pluginLabels.ts',
    'views/shell/extensions/StatusWidgetsGrid.tsx',
    'views/shell/extensions/InstalledPluginCard.tsx',
    'views/shell/extensions/InstalledPluginsTab.tsx',
    'views/shell/extensions/CatalogStudioTab.tsx',
    'components/Composer.tsx',
    'components/composer/PromptTemplatesPopover.tsx',
    'views/orchestrate/OrchestrateView.tsx',
    'views/orchestrate/WorkflowPresetsCard.tsx',
    'styles/components/35-plugins-collab.css',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(webSrc, rel), 'utf8');
    const lines = content.split(/\r?\n/).length;
    assert.ok(lines <= 650, `${rel} must stay <= 650 lines (got ${lines})`);
  }
});
