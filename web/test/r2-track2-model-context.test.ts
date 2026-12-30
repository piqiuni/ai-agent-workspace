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
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import { quickWindow as zhQuickWindow } from '../src/i18n/locales/zh-CN/quickWindow';
import { quickWindow as enQuickWindow } from '../src/i18n/locales/en-US/quickWindow';
import type { Host, HostProviderCapability, ModelInfo } from '../src/lib/api';
import {
  CLI_PROVIDER_ORDER,
  formatEffortPillLabel,
  modelsForProvider,
  resolveConcreteEffort,
  resolveConcreteModel,
  resolveContextCapacity,
  resolveModelContextWindow,
} from '../src/lib/cliModelCatalog';
import { readUsage } from '../src/lib/sessionUsage';
import {
  ComposerModelEffortPopover,
  ComposerModelEffortTrigger,
  type ComposerModelProviderGroup,
} from '../src/components/ComposerModelEffortPopover';
import { ComposerContextIndicator } from '../src/components/ComposerContextIndicator';
import { Composer } from '../src/components/Composer';
import { DraftComposerOptions } from '../src/components/composer/DraftComposerOptions';
import { DraftSessionView } from '../src/components/DraftSessionView';
import { PopoutSessionView } from '../src/views/PopoutSessionView';
import { SecondarySplitPane, type SecondarySplitSessionState } from '../src/views/console/SecondarySplitPane';
import { QuickWindowProjectPickerPopover } from '../src/views/quickWindow/QuickWindowProjectPicker';
import { QuickWindowComposerBar } from '../src/views/quickWindow/QuickWindowComposerBar';
import { TranscriptStore } from '../src/lib/transcriptStore';
import { inferClaudeContextWindow, extractClaudeUsageFromText } from '../../server/src/claude/usage.js';
import { parseClaudeStreamJsonLine } from '../../server/src/providers/claude/streamParser.js';
import {
  inferAgyContextWindow,
  createLocalAgyTranscriptState,
  applyLocalAgyTranscriptLine,
  buildLocalAgyReadResult,
} from '../../server/src/sessions/localAgyTranscript.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');

const sampleHost: Host = {
  id: 'host-local',
  name: 'Local Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: '0.172.0',
  providers: ['codex', 'claude-code', 'agy'],
};

const sixCodexModels: ModelInfo[] = [
  { id: 'gpt-5.4', displayName: 'gpt-5.4', description: null, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'gpt-5', displayName: 'gpt-5', description: null, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'gpt-5-mini', displayName: 'gpt-5-mini', description: null, isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'gpt-4.1', displayName: 'gpt-4.1', description: null, isDefault: false, defaultReasoningEffort: null, supportedReasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'o3', displayName: 'o3', description: null, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high'] },
  { id: 'o4-mini', displayName: 'o4-mini', description: null, isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'] },
];

const readyClaudeCap: HostProviderCapability = {
  hostId: 'host-local',
  provider: 'claude-code',
  availability: 'available',
  version: '2.0',
  capabilities: {
    discover: 'supported',
    read: 'supported',
    stream: 'supported',
    send: 'supported',
    interrupt: 'supported',
    imageInput: 'supported',
    approval: 'unsupported',
    fork: 'unsupported',
    slash: 'unsupported',
    mention: 'unsupported',
    terminal: 'supported',
  },
  probe: null,
};

test('cliModelCatalog resolves concrete models in strict precedence and exact context windows', () => {
  assert.deepEqual(CLI_PROVIDER_ORDER, ['codex', 'claude-code', 'agy']);
  assert.equal(resolveConcreteModel({ provider: 'codex' }).id, 'gpt-5.4');
  assert.equal(resolveConcreteModel({ provider: 'claude-code' }).id, 'claude-sonnet-4-6');
  assert.equal(resolveConcreteModel({ provider: 'agy' }).id, 'claude-sonnet-4-6');

  const customDefault: ModelInfo = {
    id: 'gpt-5.4-codex',
    displayName: 'GPT-5.4 Codex',
    description: null,
    isDefault: true,
    defaultReasoningEffort: 'high',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
  };
  assert.equal(
    resolveConcreteModel({ provider: 'codex', hostModels: [customDefault] }).id,
    'gpt-5.4-codex',
  );
  assert.equal(
    resolveConcreteModel({
      provider: 'codex',
      configuredModel: 'configured-m',
      hostModels: [customDefault],
    }).id,
    'configured-m',
  );
  assert.equal(
    resolveConcreteModel({
      provider: 'codex',
      sessionModel: 'session-m',
      configuredModel: 'configured-m',
      hostModels: [customDefault],
    }).id,
    'session-m',
  );
  assert.equal(
    resolveConcreteModel({
      provider: 'codex',
      modelOverride: 'override-m',
      sessionModel: 'session-m',
      configuredModel: 'configured-m',
      hostModels: [customDefault],
    }).id,
    'override-m',
  );
  assert.equal(
    resolveConcreteEffort({
      matchedModel: customDefault,
      effortOverride: '',
      sessionEffort: '',
      configuredEffort: 'medium',
    }),
    'medium',
  );

  // Context window lookup table
  assert.equal(resolveModelContextWindow('gpt-5.4'), 272_000);
  assert.equal(resolveModelContextWindow('gpt-5-mini'), 272_000);
  assert.equal(resolveModelContextWindow('o3'), 200_000);
  assert.equal(resolveModelContextWindow('o4-mini'), 200_000);
  assert.equal(resolveModelContextWindow('gpt-4.1-mini'), 1_047_576);
  assert.equal(resolveModelContextWindow('deepseek-chat'), 128_000);
  assert.equal(resolveModelContextWindow('claude-sonnet-4-6'), 200_000);
  assert.equal(resolveModelContextWindow('claude-sonnet-4-6-1m'), 1_000_000);
  assert.equal(resolveModelContextWindow('claude-opus-4-6[1m]'), 1_000_000);
  assert.equal(resolveModelContextWindow('gemini-2.5-pro'), 1_000_000);

  // Effort pill labels
  assert.equal(formatEffortPillLabel('low'), 'Low');
  assert.equal(formatEffortPillLabel('medium'), 'Med');
  assert.equal(formatEffortPillLabel('high'), 'High');
  assert.equal(formatEffortPillLabel('xhigh'), 'XHigh');
  assert.equal(formatEffortPillLabel('max'), 'Max');
});

test('2-column Paseo-style popover renders CLI rail, persistent search across CLIs, Default pill, and segmented effort pills', () => {
  setLocale('zh-CN');
  const groups: ComposerModelProviderGroup[] = [
    { provider: 'codex', label: 'Codex', enabled: true, models: sixCodexModels },
    { provider: 'claude-code', label: 'Claude Code', enabled: true, models: modelsForProvider('claude-code') },
    { provider: 'agy', label: 'AGY', enabled: false, reason: 'CLI 不可用', models: modelsForProvider('agy') },
  ];

  // >5 models shows search input, no raw range slider, shows Default pill & segmented pills
  const codexPopover = renderToStaticMarkup(
    createElement(ComposerModelEffortPopover, {
      open: true,
      models: sixCodexModels,
      providerGroups: groups,
      activeProvider: 'codex',
      modelOverride: 'gpt-5.4',
      effortOverride: 'high',
      effortOptions: ['low', 'medium', 'high', 'max'],
      onSelectModel: () => {},
      onSelectProviderModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onClose: () => {},
    }),
  );
  assert.match(codexPopover, /data-testid="composer-model-cli-rail"/);
  assert.match(codexPopover, /aria-selected="true"[^>]*data-cli-preview="codex"/);
  assert.match(codexPopover, /data-cli-preview="claude-code"/);
  assert.match(codexPopover, /data-cli-preview="agy"/);
  assert.match(codexPopover, /data-testid="composer-model-filter"/);
  assert.match(codexPopover, /composer-model-effort__default-pill/);
  assert.match(codexPopover, /data-testid="composer-effort-pills"/);
  assert.doesNotMatch(codexPopover, /type="range"/);
  assert.match(codexPopover, /data-effort-level="low"/);
  assert.match(codexPopover, /data-effort-level="medium"[^>]*>Med</);
  assert.match(codexPopover, /data-effort-level="high"[^>]*aria-pressed="true"/);
  assert.match(codexPopover, /data-effort-level="max"/);
  assert.match(codexPopover, /data-model-option="gpt-5\.4"[^>]*data-model-provider="codex"/);

  // With CLI rail, <=5 models keeps search input visible so row Y-coordinates never jump across CLIs
  const claudePopover = renderToStaticMarkup(
    createElement(ComposerModelEffortPopover, {
      open: true,
      models: modelsForProvider('claude-code'),
      providerGroups: groups,
      activeProvider: 'claude-code',
      modelOverride: '',
      sessionModel: 'claude-sonnet-4-6',
      effortOverride: '',
      effortOptions: ['low', 'medium', 'high', 'max'],
      onSelectModel: () => {},
      onSelectProviderModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onClose: () => {},
    }),
  );
  assert.match(claudePopover, /data-testid="composer-model-filter"/);
  assert.match(claudePopover, /aria-selected="true"[^>]*data-model-option="claude-sonnet-4-6"/);

  // Without CLI rail, <=5 models still hides search input
  const singleColPopover = renderToStaticMarkup(
    createElement(ComposerModelEffortPopover, {
      open: true,
      models: modelsForProvider('claude-code'),
      activeProvider: 'claude-code',
      modelOverride: '',
      sessionModel: 'claude-sonnet-4-6',
      effortOverride: '',
      effortOptions: ['low', 'medium', 'high', 'max'],
      onSelectModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(singleColPopover, /data-testid="composer-model-filter"/);

  // v0.1.92: Unified model trigger merges reasoning effort inside one clickable capsule.
  const triggerHtml = renderToStaticMarkup(
    createElement(ComposerModelEffortTrigger, {
      provider: 'claude-code',
      displayModel: 'claude-sonnet-4-6',
      displayEffort: 'high',
      open: false,
      disabled: false,
      onToggle: () => {},
    }),
  );
  assert.match(triggerHtml, /agent-badge--claude-code/);
  assert.match(triggerHtml, /claude-sonnet-4-6/);
  assert.match(triggerHtml, /composer-model-effort__sep/);
  assert.match(triggerHtml, /data-testid="composer-model-effort-level">High/);
});

test('Draft & Active composers unify CLI + model trigger and NEVER show Provider 默认 or bare 模型', () => {
  setLocale('zh-CN');

  const activeHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-local',
      sessionId: 'codex-1',
      running: false,
      activeTurnId: null,
      provider: 'codex',
      usage: { used: 68_000, size: 272_000, cost: null, steps: 3, updatedAt: 1 },
    }),
  );
  assert.doesNotMatch(activeHtml, /data-testid="handoff-provider-selector"/);
  assert.match(activeHtml, /data-testid="composer-model-effort-trigger"/);
  assert.match(activeHtml, /agent-badge--codex/);
  assert.match(activeHtml, /gpt-5\.4/);
  assert.doesNotMatch(activeHtml, />模型</);
  assert.match(activeHtml, /data-testid="composer-context-indicator"/);
  assert.match(activeHtml, /25% · 68K/);

  const draftOptionsHtml = renderToStaticMarkup(
    createElement(DraftComposerOptions, {
      draft: {
        id: 'd1',
        hostId: 'host-local',
        workspaceId: null,
        cwd: '/repo',
        workspaceKey: 'host-local:/repo',
        provider: 'claude-code',
        model: '',
        effort: '',
        agyMode: '',
        permission: 'default',
        initialText: '',
        lockWorkspace: false,
        sourceLabel: null,
      },
      host: sampleHost,
      capabilities: [readyClaudeCap],
      hostModels: [],
      claudeResumeMode: 'turn-resume',
      onChangeDraft: () => {},
    }),
  );
  assert.doesNotMatch(draftOptionsHtml, /draft-provider-menu/);
  assert.doesNotMatch(draftOptionsHtml, /Provider 默认/);
  assert.match(draftOptionsHtml, /agent-badge--claude-code/);
  assert.match(draftOptionsHtml, /claude-sonnet-4-6/);

  const draftViewHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: {
        id: 'd2',
        hostId: 'host-local',
        workspaceId: null,
        cwd: '/repo',
        workspaceKey: 'host-local:/repo',
        provider: 'codex',
        model: '',
        effort: '',
        agyMode: '',
        permission: 'default',
        initialText: '',
        lockWorkspace: false,
        sourceLabel: null,
      },
      hosts: [sampleHost],
      workspaces: [],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(draftViewHtml, /data-testid="composer-context-indicator"/);
  assert.match(draftViewHtml, /0% · 0/);
  assert.doesNotMatch(draftViewHtml, /Provider 默认/);
});

test('ComposerContextIndicator tones, QuickWindow picker cleanup, Popout/Split mount, and server size fallbacks', () => {
  setLocale('en-US');

  assert.equal(resolveContextCapacity(null, 'gpt-5.4').usedPct, 0);
  assert.equal(resolveContextCapacity({ used: 220_000, size: 272_000 }, 'gpt-5.4').tone, 'warn');
  assert.equal(resolveContextCapacity({ used: 260_000, size: 272_000 }, 'gpt-5.4').tone, 'danger');

  const warnHtml = renderToStaticMarkup(
    createElement(ComposerContextIndicator, {
      usage: { used: 220_000, size: 272_000 },
      model: 'gpt-5.4',
    }),
  );
  assert.match(warnHtml, /is-warn/);
  assert.match(warnHtml, /data-context-tone="warn"/);
  assert.match(warnHtml, /81% · 220K/);
  assert.match(warnHtml, /width="14" height="14"/);

  const dangerHtml = renderToStaticMarkup(
    createElement(ComposerContextIndicator, {
      usage: { used: 260_000, size: 272_000 },
      model: 'gpt-5.4',
    }),
  );
  assert.match(dangerHtml, /is-danger/);
  assert.match(dangerHtml, /data-context-tone="danger"/);

  // Quick Window project picker no longer shows provider chips
  const pickerHtml = renderToStaticMarkup(
    createElement(QuickWindowProjectPickerPopover, {
      open: true,
      mode: 'temporary',
      selectedHostId: 'host-local',
      selectedProject: null,
      hosts: [sampleHost],
      logicalProjects: [],
      onClose: () => {},
      onSelectTemporary: () => {},
      onSelectProject: () => {},
    }),
  );
  assert.doesNotMatch(pickerHtml, /quick-window__provider-chips/);
  assert.doesNotMatch(pickerHtml, /data-qw-pick-provider/);

  // Quick Window composer bar renders concrete model trigger
  const qwBarHtml = renderToStaticMarkup(
    createElement(QuickWindowComposerBar, {
      userId: 'u1',
      mode: 'temporary',
      targetHostId: 'host-local',
      selectedProject: null,
      selectedProvider: 'auto',
      effectiveProvider: 'claude-code',
      selectedProfileId: '',
      selectedModel: '',
      selectedEffort: '',
      models: modelsForProvider('claude-code'),
      profiles: [],
      hosts: [sampleHost],
      logicalProjects: [],
      activeTemplates: [],
      hasSelectedSession: false,
      expanded: false,
      historyOpen: false,
      openPopover: 'none',
      message: '',
      attachments: [],
      capturing: false,
      capability: readyClaudeCap,
      capabilitySettledHost: 'host-local',
      capabilityLoading: false,
      canSend: true,
      sending: false,
      warning: '',
      error: '',
      voice: {
        enabled: false,
        active: false,
        state: { phase: 'idle', interim: '', finalText: '', error: null },
        start: () => {},
        stop: () => {},
        abort: () => {},
        dismissError: () => {},
      },
      messageRef: { current: null },
      onOpenPopoverChange: () => {},
      onSelectTemporary: () => {},
      onSelectProject: () => {},
      onSelectProvider: () => {},
      onSelectProfileId: () => {},
      onSelectModel: () => {},
      onResetModel: () => {},
      onChangeEffort: () => {},
      onResetEffort: () => {},
      onMessageChange: () => {},
      onMessageKeyDown: () => {},
      onCaptureScreen: () => {},
      onRemoveAttachment: () => {},
      onSend: () => {},
    }),
  );
  assert.match(qwBarHtml, /agent-badge--claude-code/);
  assert.match(qwBarHtml, /claude-sonnet-4-6/);
  assert.doesNotMatch(qwBarHtml, /Default model/);

  // SecondarySplitPane displays context indicator bar with real usage
  const splitState: SecondarySplitSessionState = {
    tab: { id: 't1', kind: 'agent', hostId: 'host-local', sessionId: 's1' },
    hostId: 'host-local',
    sessionId: 's1',
    host: sampleHost,
    session: {
      id: 's1',
      title: 'Demo',
      cwd: '/repo',
      nativeProjectId: null,
      projectId: null,
      source: null,
      updatedAt: 1,
      createdAt: 1,
      status: 'idle',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      preview: null,
      liveOwner: null,
      ownership: 'hub-owned',
    },
    service: null,
    selectedClaude: false,
    store: new TranscriptStore(),
    structure: [],
    approvals: [],
    acpUsage: { used: 136_000, size: 272_000, cost: null, steps: 2, updatedAt: 1 },
    swarmEvent: null,
    swarmSnapshot: null,
    sessionLoading: false,
    sessionOpen: { phase: 'ready', startedAt: 1, updatedAt: 1, attempt: 1, detail: '' },
    hasServerOlder: false,
    loadingOlderHistory: false,
    loadFullHistory: async () => {},
    approvalBusyId: null,
    decideApproval: async () => {},
  };
  const splitHtml = renderToStaticMarkup(
    createElement(SecondarySplitPane, {
      secondary: splitState,
      hosts: [sampleHost],
      showActivity: false,
      openLocalFile: () => {},
      openMedia: () => {},
      onCloseTab: () => {},
    }),
  );
  assert.match(splitHtml, /data-testid="composer-context-indicator"/);
  assert.match(splitHtml, /50% · 136K/);

  // PopoutSessionView compiles and renders cleanly
  const popoutHtml = renderToStaticMarkup(
    createElement(PopoutSessionView, {
      user: { id: 'u1', username: 'alice', role: 'admin' },
      hostId: 'host-local',
      sessionId: 's1',
    }),
  );
  assert.match(popoutHtml, /data-testid="popout-session-view"/);

  // Client readUsage fallback size
  assert.equal(readUsage({ used: 50_000, size: null, steps: 1, model: 'claude-sonnet-4-6' })?.size, 200_000);
  assert.equal(readUsage({ used: 50_000, size: null, steps: 1 }, 'gemini-2.5-pro')?.size, 1_000_000);

  // Server fallback size helpers
  assert.equal(inferClaudeContextWindow('claude-sonnet-4-6'), 200_000);
  assert.equal(inferClaudeContextWindow('claude-sonnet-4-6[1m]'), 1_000_000);
  const claudeUsage = extractClaudeUsageFromText(
    JSON.stringify({
      type: 'assistant',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-opus-4-6',
        usage: { input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0, output_tokens: 300 },
      },
    }),
  );
  assert.equal(claudeUsage.usage?.size, 200_000);
  const streamParsed = parseClaudeStreamJsonLine(
    JSON.stringify({
      type: 'assistant',
      message: {
        model: 'claude-sonnet-4-6-1m',
        content: [{ type: 'text', text: 'hi' }],
        usage: { input_tokens: 100, output_tokens: 20 },
      },
    }),
  );
  assert.equal(streamParsed?.usage?.size, 1_000_000);

  assert.equal(inferAgyContextWindow('gemini-2.5-pro'), 1_000_000);
  assert.equal(inferAgyContextWindow('gpt-5.4'), 272_000);
  const agyState = createLocalAgyTranscriptState('conv-test');
  applyLocalAgyTranscriptLine(
    agyState,
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      model: 'gemini-2.5-pro',
      input_tokens: 10_000,
      output_tokens: 500,
      content: 'ok',
    }),
  );
  const agyRead = buildLocalAgyReadResult(agyState, { mtimeMs: 1_000, size: 100 });
  assert.equal(agyRead.usage?.size, 1_000_000);
});

test('CSS guardrails, line limits, and i18n parity for Track 2 files', () => {
  for (const rel of [
    'styles/components/02-quick-compose.css',
    'styles/components/54-composer-popover.css',
    'styles/components/88-quick-window-redesign.css',
  ]) {
    const css = fs.readFileSync(path.join(webSrc, rel), 'utf8');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${rel} contains hex color`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, `${rel} contains rgb/hsl`);
    assert.equal(/backdrop-filter/i.test(css), false, `${rel} contains backdrop-filter`);
    assert.equal(/\/\*[^*]*#\d+/.test(css), false, `${rel} contains #issue comment`);
  }

  const quickCss = fs.readFileSync(path.join(webSrc, 'styles/components/02-quick-compose.css'), 'utf8');
  assert.doesNotMatch(quickCss, /quick-window__popover-anchor\s*>\s*\*\s*\{[^}]*width:\s*100%/);
  const redesignCss = fs.readFileSync(path.join(webSrc, 'styles/components/88-quick-window-redesign.css'), 'utf8');
  assert.doesNotMatch(redesignCss, /min\(214px/);

  assert.deepEqual(Object.keys(zhComposer).sort(), Object.keys(enComposer).sort());
  assert.deepEqual(Object.keys(zhQuickWindow).sort(), Object.keys(enQuickWindow).sort());
});
