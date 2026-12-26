import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type {
  Host,
  ImageStudioItemPublic,
  ImageStudioSettingsPublic,
  MemoryIndexResponse,
  PluginCatalogEntry,
  PluginsDiscoveryResponse,
  TaskItem,
} from '../src/lib/api';
import { DEFAULT_RECAP_SCOPE, type RecapSettings } from '../src/lib/api/recap';
import type { RecapScheduleRecord } from '../src/lib/api/recapSchedule';

Object.assign(globalThis, { React });

const { DEFAULT_COMPOSER_DRAFT, ImageStudioComposer } = await import(
  '../src/views/imageStudio/ImageStudioComposer'
);
const { ImageStudioGallery } = await import('../src/views/imageStudio/ImageStudioGallery');
const { ImageStudioHistoryDetail } = await import(
  '../src/views/imageStudio/ImageStudioHistoryDetail'
);
const { ImageStudioSettingsDrawer } = await import(
  '../src/views/imageStudio/ImageStudioSettingsDrawer'
);
const { RecapSettingsDrawer } = await import('../src/views/recap/RecapSettingsDrawer');
const { RecapScheduleSection } = await import('../src/views/recap/RecapScheduleSection');
const { PlanTemplatesModal } = await import('../src/views/plan/PlanTemplatesModal');
const { PlanSettingsBar } = await import('../src/views/plan/PlanSettingsBar');
const { SchedulesView } = await import('../src/views/schedules/SchedulesView');
const { ScheduleEditorDialog } = await import('../src/views/schedules/ScheduleEditorDialog');
const { OrchestrateTasksCard } = await import('../src/views/orchestrate/OrchestrateTasksCard');
const { OrchestrateView } = await import('../src/views/orchestrate/OrchestrateView');
const { ExtensionsSlotView } = await import('../src/views/shell/ExtensionsSlotView');
const { McpSkillsPanel } = await import('../src/views/settings/mcpSkills/McpSkillsPanel');

const sampleItem: ImageStudioItemPublic = {
  id: 'w4-img-1',
  batchId: 'w4-batch-1',
  provider: 'openai-compatible',
  model: 'gpt-image-1',
  prompt: 'minimalist desk at golden hour',
  negativePrompt: 'watermark, blur',
  revisedPrompt: 'warm architectural desk at golden hour',
  params: {
    category: 'interior',
    size: '1024x1024',
    aspectRatio: '1:1',
    quality: 'high',
    style: 'natural',
    n: 1,
    seed: 42,
    responseFormat: 'b64_json',
    steps: 20,
    guidanceScale: 7,
    extraParams: {},
    referenceImageCount: 2,
  },
  filename: 'w4-img-1.png',
  mime: 'image/png',
  bytes: 2048,
  width: 1024,
  height: 1024,
  url: '/api/image-studio/items/w4-img-1/file',
  downloadUrl: '/api/image-studio/items/w4-img-1/file?download=1',
  createdAt: 1_735_000_000_000,
};

const sampleSettings: ImageStudioSettingsPublic = {
  activeProvider: 'openai-compatible',
  providers: {
    'openai-compatible': {
      apiBaseUrl: 'https://api.example.com/v1',
      model: 'gpt-image-1',
      modelEndpointId: 'ep-1',
      apiKeyConfigured: false,
      apiKeyHint: null,
    },
    'gemini-imagen': {
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'imagen-3.0-generate-002',
      modelEndpointId: null,
      apiKeyConfigured: false,
      apiKeyHint: null,
    },
    'gemini-generate': {
      apiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.0-flash-exp-image-generation',
      modelEndpointId: null,
      apiKeyConfigured: false,
      apiKeyHint: null,
    },
  },
  defaults: {
    model: 'gpt-image-1',
    size: '1024x1024',
    aspectRatio: '1:1',
    quality: 'auto',
    style: '',
    n: 1,
    responseFormat: 'b64_json',
    steps: null,
    guidanceScale: null,
  },
  updatedAt: null,
};

const sampleHost: Host = {
  id: 'h-1',
  name: 'Local Workstation',
  kind: 'local',
  providers: ['codex', 'claude', 'agy'],
  enabled: true,
};

const idleArchive = { status: 'idle' as const, loadedBytes: 0, totalBytes: 0, message: '' };

const galleryCallbacks = {
  onSearchChange: () => {},
  onCategoryChange: () => {},
  onSelectTemplate: () => {},
  onRefresh: () => {},
  onLoadMore: () => {},
  onPreview: () => {},
  onCopyPrompt: () => {},
  onReuseParams: () => {},
  onDelete: () => {},
  onToggleSelect: () => {},
  onSelectAll: () => {},
  onToggleBatch: () => {},
  onClearSelection: () => {},
  onDownloadSelected: () => {},
  onClearFilters: () => {},
};

test('ImageStudio Wave 4: credential disambiguation, endpoint reuse, ref bar, detail drawer, and collapsible templates', () => {
  setLocale('zh-CN');
  const drawerHtml = renderToStaticMarkup(
    createElement(ImageStudioSettingsDrawer, {
      open: true,
      settings: sampleSettings,
      modelEndpoints: [
        {
          id: 'ep-1',
          displayName: 'Shared OpenAI',
          protocol: 'openai-compatible-chat',
          networkClass: 'public-https',
          authMode: 'bearer',
          enabled: true,
          credentialConfigured: true,
          available: true,
          models: [],
        },
        {
          id: 'ep-gem',
          displayName: 'Gemini Only',
          protocol: 'gemini-generate-content',
          networkClass: 'public-https',
          authMode: 'bearer',
          enabled: true,
          credentialConfigured: true,
          available: true,
          models: [],
        },
      ],
      onClose: () => {},
      onSaved: () => {},
    }),
  );
  assert.match(drawerHtml, /data-image-studio-credential-guide="true"/);
  assert.match(drawerHtml, /data-image-studio-endpoint-select="true"/);
  assert.match(drawerHtml, /Shared OpenAI/);
  assert.doesNotMatch(drawerHtml, /Gemini Only/);

  const composerHtml = renderToStaticMarkup(
    createElement(ImageStudioComposer, {
      draft: { ...DEFAULT_COMPOSER_DRAFT, provider: 'openai-compatible' },
      settings: sampleSettings,
      generating: false,
      error: '',
      onChange: () => {},
      onGenerate: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(composerHtml, /image-studio-ref-bar/);
  assert.doesNotMatch(composerHtml, /class="image-studio-hint"/);

  const detailHtml = renderToStaticMarkup(
    createElement(ImageStudioHistoryDetail, {
      item: sampleItem,
      onClose: () => {},
      onReuseParams: () => {},
      onCopyPrompt: () => {},
    }),
  );
  assert.match(detailHtml, /data-image-studio-detail="true"/);
  assert.match(detailHtml, /minimalist desk at golden hour/);
  assert.match(detailHtml, /watermark, blur/);
  assert.match(detailHtml, /warm architectural desk at golden hour/);
  assert.match(detailHtml, /1024×1024/);

  const emptyGalleryHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [],
      total: 0,
      searchTotal: 0,
      loading: false,
      loadError: '',
      search: '',
      categoryFilter: '',
      categories: [],
      selectedIds: [],
      selectedTemplateId: null,
      archive: idleArchive,
      ...galleryCallbacks,
    }),
  );
  assert.match(emptyGalleryHtml, /<details[^>]*class="image-studio-templates-details"[^>]*open=""/);

  const filledGalleryHtml = renderToStaticMarkup(
    createElement(ImageStudioGallery, {
      items: [sampleItem],
      total: 1,
      searchTotal: 1,
      loading: false,
      loadError: '',
      search: '',
      categoryFilter: '',
      categories: [],
      selectedIds: [],
      selectedTemplateId: null,
      onOpenDetail: () => {},
      archive: idleArchive,
      ...galleryCallbacks,
    }),
  );
  assert.match(filledGalleryHtml, /<details class="image-studio-templates-details" data-image-studio-templates-details="true">/);
  assert.doesNotMatch(filledGalleryHtml, /<details[^>]*class="image-studio-templates-details"[^>]*open=""/);
  assert.match(filledGalleryHtml, /data-image-studio-open-detail="w4-img-1"/);
});

test('Recap Wave 4: single executor switcher and collapsed advanced disclosures preserve SSR markers', () => {
  setLocale('zh-CN');
  const settings: RecapSettings = {
    scope: DEFAULT_RECAP_SCOPE,
    timeZone: 'Asia/Shanghai',
    cutoverHour: 4,
    executorKind: 'cli-agent',
    cliHostId: 'h-1',
    cliProvider: 'codex',
    cliModel: null,
    cliEffort: null,
    promptTemplate: 'Summarize',
    timeoutMs: 120_000,
  };
  const schedule: RecapScheduleRecord = {
    userId: 'u-1',
    enabled: true,
    cadence: 'daily',
    hour: 9,
    minute: 0,
    timeZone: 'Asia/Shanghai',
    catchUpMissed: true,
    nextRunAt: Date.now() + 3_600_000,
    lastRunAt: null,
    lastPeriodKey: null,
    lastStatus: null,
    updatedAt: Date.now(),
  };

  const drawerHtml = renderToStaticMarkup(
    createElement(RecapSettingsDrawer, {
      settings,
      dateKey: '2026-12-27',
      onDateKeyChange: () => {},
      hosts: [{ id: 'h-1', name: 'Local' }],
      workspaces: [{ id: 'w-1', label: 'Workspace' }],
      autoLoad: false,
      onSave: () => {},
      onClose: () => {},
      schedule,
      onSaveSchedule: () => {},
    }),
  );
  assert.doesNotMatch(drawerHtml, /data-recap-executor-select/);
  assert.match(drawerHtml, /data-recap-executor-toggle/);
  assert.match(drawerHtml, /<details class="recap-advanced-details" data-recap-advanced-exec="true">/);
  assert.match(drawerHtml, /<details class="recap-advanced-details" data-recap-advanced-scope="true">/);
  assert.match(drawerHtml, /<details class="recap-advanced-details" data-recap-advanced-schedule="true">/);

  const scheduleHtml = renderToStaticMarkup(
    createElement(RecapScheduleSection, { schedule, onSave: () => {} }),
  );
  assert.match(scheduleHtml, /data-recap-schedule-section/);
  assert.match(scheduleHtml, /data-recap-advanced-schedule="true"/);
});

test('Plan & Schedules Wave 4: templates modal, settings trigger, and starter templates render cleanly', () => {
  setLocale('zh-CN');
  const modalHtml = renderToStaticMarkup(
    createElement(PlanTemplatesModal, {
      open: true,
      projectId: 'proj-1',
      onClose: () => {},
      onApplied: () => {},
    }),
  );
  assert.match(modalHtml, /data-testid="plan-templates-modal"|class="dialog"/);
  assert.match(modalHtml, /type="checkbox"/);

  const barHtml = renderToStaticMarkup(
    createElement(PlanSettingsBar, {
      projects: [{ id: 'proj-1', name: 'Demo', workspaceIds: [] } as never],
      projectId: 'proj-1',
      onSelectProject: () => {},
      config: null,
      capabilities: null,
      onConfigSaved: () => {},
      onReload: () => {},
      onOpenTemplates: () => {},
    }),
  );
  assert.match(barHtml, /data-testid="plan-open-templates-btn"|button/);

  const emptySchedulesHtml = renderToStaticMarkup(
    createElement(SchedulesView, {
      hosts: [sampleHost],
      onOpenSession: () => {},
      initialSchedules: [],
      autoLoad: false,
    }),
  );
  assert.match(emptySchedulesHtml, /data-testid="schedules-starter-templates"/);
  const templateButtons = emptySchedulesHtml.match(/data-schedule-template="/g) ?? [];
  assert.equal(templateButtons.length, 5);

  const editorHtml = renderToStaticMarkup(
    createElement(ScheduleEditorDialog, {
      open: true,
      hosts: [sampleHost],
      initial: null,
      saving: false,
      error: '',
      onClose: () => {},
      onSave: async () => {},
    }),
  );
  assert.match(editorHtml, /data-testid="schedule-editor-templates"/);
});

test('Orchestrate Wave 4: clear-failed button, error details, and memory diagnostics render', () => {
  setLocale('zh-CN');
  const failedTask: TaskItem = {
    id: 'turn:h-1:t-1',
    kind: 'turn',
    nativeId: 't-1',
    hostId: 'h-1',
    hostName: 'Local Workstation',
    provider: 'agy',
    conversationId: 'conv-1',
    title: 'Broken turn',
    state: 'failed',
    availability: 'reachable',
    freshness: 'live',
    createdAt: Date.now() - 1000,
    updatedAt: Date.now(),
    errorCode: 'provider_error',
    errorMessage: 'upstream timeout after 30s',
  };

  const tasksHtml = renderToStaticMarkup(
    createElement(OrchestrateTasksCard, {
      tasks: [failedTask],
      tasksError: '',
      onClearFailed: () => {},
      onOpenTasks: () => {},
      onOpenInbox: () => {},
      onOpenSession: () => {},
    }),
  );
  assert.match(tasksHtml, /data-testid="orchestrate-clear-failed-btn"/);
  assert.match(tasksHtml, /data-testid="orchestrate-task-error"/);
  assert.match(tasksHtml, /provider_error: upstream timeout after 30s/);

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
      initialTab: 'memory',
      initialTasks: [failedTask],
      initialDelegations: [],
      initialWorkers: [],
      autoLoad: false,
    }),
  );
  assert.match(orchestrateHtml, /data-testid="orchestrate-memory-empty"/);
  assert.match(orchestrateHtml, /PROJECT_MEMORY\.md/);
  assert.match(orchestrateHtml, /AGENTS\.md/);
  // Verify MemoryIndexResponse typing stays compatible for empty diagnostics view
  const _unused: MemoryIndexResponse | null = null;
  assert.equal(_unused, null);
});

test('Extensions Wave 4 (A2): adds mcp-skills tab, cross-links Settings, deduplicates Meetings, stays <= 650 lines', () => {
  setLocale('zh-CN');
  const meetingsCatalogEntry: PluginCatalogEntry = {
    id: 'meetings',
    name: 'Meetings',
    version: '1.0.0',
    description: 'Built-in meetings',
    author: 'Sovrel',
    schemaVersion: 'sovrel-plugin-v2',
    entrySlot: 'extensions',
    capabilities: ['quick_action'],
    installed: false,
  } as unknown as PluginCatalogEntry;
  const runbookEntry: PluginCatalogEntry = {
    ...meetingsCatalogEntry,
    id: 'incident-runbook',
    name: 'Incident Runbook',
  };
  const discovery: PluginsDiscoveryResponse = {
    plugins: [],
    diagnostics: [],
    catalog: [meetingsCatalogEntry, runbookEntry],
  } as unknown as PluginsDiscoveryResponse;

  const catalogHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: [],
      onSelectActivity: () => {},
      onOpenSettings: () => {},
      initialTab: 'catalog',
      initialDiscovery: discovery,
      autoLoad: false,
    }),
  );
  assert.match(catalogHtml, /data-extensions-tab-button="mcp-skills"/);
  assert.doesNotMatch(catalogHtml, /data-catalog-id="meetings"/);
  assert.match(catalogHtml, /data-catalog-id="incident-runbook"/);

  const mcpTabHtml = renderToStaticMarkup(
    createElement(ExtensionsSlotView, {
      activities: [],
      onSelectActivity: () => {},
      onOpenSettings: () => {},
      initialTab: 'mcp-skills',
      initialDiscovery: discovery,
      autoLoad: false,
    }),
  );
  assert.match(mcpTabHtml, /data-testid="extensions-mcp-skills-pane"/);
  assert.match(mcpTabHtml, /data-testid="extensions-open-settings-mcp-skills"/);
  assert.doesNotMatch(mcpTabHtml, /data-testid="mcp-skills-extensions-note"/);

  const settingsMcpHtml = renderToStaticMarkup(createElement(McpSkillsPanel, {}));
  assert.match(settingsMcpHtml, /data-testid="mcp-skills-extensions-note"/);

  const extSource = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'views', 'shell', 'ExtensionsSlotView.tsx'),
    'utf8',
  );
  const extLines = extSource.split(/\r?\n/).length;
  assert.ok(extLines <= 650, `ExtensionsSlotView.tsx must stay <= 650 lines (got ${extLines})`);
});
