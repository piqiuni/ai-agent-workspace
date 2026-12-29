import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import '../src/i18n/dialogCatalogs';

import type {
  Host,
  HostProviderAuthMatrix,
  HostProviderAuthProvider,
  LogicalProject,
  ProviderId,
  Workspace,
} from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  isProviderAuthAuthenticated,
  shouldShowProviderAuthStaleBadge,
} from '../src/lib/providerAuth';
import {
  DEFAULT_PROJECT_RULE_PREFS,
  loadProjectRulePrefs,
  saveProjectRulePrefs,
} from '../src/lib/projectPrefs';
import {
  SHORTCUT_DEFINITIONS,
  comboFromKeyboardEvent,
  findShortcutConflict,
  getEffectiveShortcutCombo,
  loadCustomShortcuts,
  normalizeKeyCombo,
  resetAllCustomShortcuts,
  resetCustomShortcut,
  setCustomShortcut,
} from '../src/lib/customShortcuts';
import { resolveGlobalShortcut } from '../src/lib/shortcuts';
import { resolveSessionKeyboardAction } from '../src/lib/sessionContextMenu';
import { SETTINGS_GROUPS } from '../src/views/settings/groups';

Object.assign(globalThis, { React });

const { HostsPanel } = await import('../src/views/settings/HostsPanel');
const { ProjectWorkspaceSettings } = await import('../src/views/ProjectWorkspaceSettings');
const { ShortcutsSettingsPanel } = await import(
  '../src/views/settings/ShortcutsSettingsPanel'
);
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

function installMockStorage() {
  const storage = new Map<string, string>();
  configureDesktopBridge(
    createBrowserDesktopBridge({
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    } as unknown as Window),
  );
  return storage;
}

function makeProviderRow(
  provider: ProviderId,
  patch: Partial<HostProviderAuthProvider> = {},
): HostProviderAuthProvider {
  return {
    provider,
    availability: 'available',
    version: '0.172.0',
    loginStatus: 'authenticated',
    cachedAt: Date.now() - 24 * 60_000,
    expiresAt: Date.now() - 14 * 60_000,
    stale: true,
    errorKind: null,
    ...patch,
  };
}

test('#23: authenticated CLI rows never display stale/已过期 badge even when cache TTL elapsed', () => {
  const signedInStale = makeProviderRow('codex', {
    availability: 'available',
    loginStatus: 'authenticated',
    stale: true,
  });
  const unauthStale = makeProviderRow('claude-code', {
    availability: 'available',
    loginStatus: 'unauthenticated',
    stale: true,
  });
  const missingRow = makeProviderRow('agy', {
    availability: 'missing',
    version: null,
    loginStatus: null,
    stale: true,
    errorKind: 'cli-missing',
  });

  assert.equal(isProviderAuthAuthenticated(signedInStale), true);
  assert.equal(shouldShowProviderAuthStaleBadge(signedInStale), false);
  assert.equal(shouldShowProviderAuthStaleBadge(unauthStale), true);
  assert.equal(shouldShowProviderAuthStaleBadge(missingRow), true);

  setLocale('zh-CN');
  const matrix: HostProviderAuthMatrix = {
    generatedAt: Date.now(),
    groups: [
      {
        hostId: 'host-local',
        name: '本机',
        kind: 'local',
        providers: [signedInStale],
      },
    ],
  };

  const markup = renderToStaticMarkup(
    createElement(HostsPanel, {
      snapshot: {
        hostCounts: { online: 1, offline: 0, disabled: 0 },
        displayHosts: [],
        hosts: [],
        telemetry: {},
        probes: {},
        samplingResources: false,
        probeBusyId: null,
        busy: false,
        providerAuth: matrix,
        providerAuthBusy: false,
        providerAuthBusyTarget: null,
        providerAuthFeedback: '',
        providerAuthError: '',
        agents: [],
        agentName: '',
        agentToken: null,
        copied: false,
        revokeAgentFor: null,
      },
      actions: {
        sampleResources: () => {},
        onAddHost: () => {},
        onImportSshConfig: () => {},
        probeHost: () => {},
        toggleHost: () => {},
        onEditHost: () => {},
        revokeAgent: () => {},
        createAgent: () => {},
        copyToken: () => {},
        setRevokeAgentFor: () => {},
        setAgentName: () => {},
        setServicesOpen: () => {},
        refreshProviderAuth: () => {},
      },
    }) as never,
  );

  assert.match(markup, /已登录/);
  assert.match(markup, /v0\.172\.0/);
  assert.match(markup, /检查于/);
  assert.match(markup, /provider-auth-row__refresh/);
  assert.doesNotMatch(markup, /已过期/);
  assert.doesNotMatch(markup, /data-provider-auth-stale="true"/);

  const collapsedMarkup = renderToStaticMarkup(
    createElement(HostsPanel, {
      snapshot: {
        hostCounts: { online: 1, offline: 0, disabled: 0 },
        displayHosts: [],
        hosts: [],
        telemetry: {},
        probes: {},
        samplingResources: false,
        probeBusyId: null,
        busy: false,
        providerAuth: {
          ...matrix,
          groups: [{
            hostId: 'host-local',
            name: '本机',
            kind: 'local',
            providers: [signedInStale, unauthStale, missingRow],
          }],
        },
        providerAuthBusy: false,
        providerAuthBusyTarget: null,
        providerAuthFeedback: '',
        providerAuthError: '',
        agents: [],
        agentName: '',
        agentToken: null,
        copied: false,
        revokeAgentFor: null,
      },
      actions: {
        sampleResources: () => {},
        onAddHost: () => {},
        onImportSshConfig: () => {},
        probeHost: () => {},
        toggleHost: () => {},
        onEditHost: () => {},
        revokeAgent: () => {},
        createAgent: () => {},
        copyToken: () => {},
        setRevokeAgentFor: () => {},
        setAgentName: () => {},
        setServicesOpen: () => {},
        refreshProviderAuth: () => {},
      },
    }) as never,
  );
  assert.match(collapsedMarkup, /data-provider-auth="codex"/);
  assert.match(collapsedMarkup, /data-provider-auth="claude-code"/);
  assert.doesNotMatch(collapsedMarkup, /data-provider-auth="agy"/);
  assert.match(collapsedMarkup, /data-provider-auth-unavailable="host-local"/);
  assert.match(collapsedMarkup, /不可用：AGY/);
  setLocale('en-US');
});

test('#24: ProjectWorkspaceSettings renders 3 plain-language cards and persists default rules', () => {
  installMockStorage();
  setLocale('zh-CN');

  const hosts: Host[] = [
    {
      id: 'h-local',
      name: '本机电脑',
      kind: 'local',
      enabled: true,
      status: 'online',
      lastSeenAt: Date.now(),
      error: null,
      serverVersion: '0.1.61',
    },
  ];
  const workspaces: Workspace[] = [
    {
      id: 'ws-1',
      projectId: 'proj-1',
      hostId: 'h-local',
      cwd: 'C:\\Projects\\ai-agent-workspace',
      branch: 'main',
      kind: 'checkout',
      parentWorkspaceId: null,
    },
  ];
  const projects: LogicalProject[] = [
    {
      id: 'proj-1',
      name: 'Sovrel 工作台',
      workspaces,
    },
  ];

  // Verify default execution rules persistence
  assert.deepEqual(loadProjectRulePrefs(), DEFAULT_PROJECT_RULE_PREFS);
  const updated = saveProjectRulePrefs({
    defaultCwdPolicy: 'project-root',
    preferWorktree: true,
    rememberLastTabs: false,
  });
  assert.deepEqual(loadProjectRulePrefs(), updated);
  assert.equal(updated.defaultCwdPolicy, 'project-root');
  assert.equal(updated.preferWorktree, true);
  assert.equal(updated.rememberLastTabs, false);

  const html = renderToStaticMarkup(
    createElement(ProjectWorkspaceSettings, {
      hosts,
      projects,
      initialWorkspaces: workspaces,
      onProjectsChange: () => {},
      onImportProjects: () => {},
    }),
  );

  assert.match(html, /data-project-card="managed-workspaces"/);
  assert.match(html, /data-project-card="quick-add-import"/);
  assert.match(html, /data-project-card="default-rules"/);
  assert.match(html, /已纳管工作区目录/);
  assert.match(html, /Sovrel 工作台/);
  assert.match(html, /C:\\Projects\\ai-agent-workspace/);
  assert.match(html, /本机电脑/);
  assert.match(html, /复制路径/);
  assert.match(html, /移出列表/);
  assert.match(html, /data-project-action="manual-add"/);
  assert.match(html, /data-project-action="scan-local"/);
  assert.match(html, /data-project-action="import-paseo"/);
  assert.match(html, /手动添加目录/);
  assert.match(html, /从本机扫描项目/);
  assert.match(html, /从 Paseo 一键导入工作区与标题/);
  assert.match(html, /默认执行规则/);
  assert.match(html, /默认工作目录策略/);
  assert.match(html, /默认在独立 Worktree 启动/);
  assert.match(html, /自动记住上次打开的标签/);
  setLocale('en-US');
});

test('#25: dedicated shortcuts group supports recording, conflict detection, persistence, reset, and live dispatch', () => {
  installMockStorage();
  setLocale('zh-CN');

  // Top-level group exists in SETTINGS_GROUPS
  assert.ok(SETTINGS_GROUPS.some((group) => group.id === 'shortcuts'));

  // Key combo extraction ignores modifier-only presses & IME composition
  assert.equal(comboFromKeyboardEvent({ key: 'Control', ctrlKey: true }), null);
  assert.equal(comboFromKeyboardEvent({ key: 'k', ctrlKey: true, isComposing: true }), null);
  assert.equal(
    comboFromKeyboardEvent({ key: 'p', code: 'KeyP', ctrlKey: true, shiftKey: true }),
    'Ctrl+Shift+P',
  );
  assert.equal(normalizeKeyCombo('cmd + shift + l'), 'Ctrl+Shift+L');

  // Default bindings work out of the box
  assert.equal(getEffectiveShortcutCombo('command-palette'), 'Ctrl+K');
  assert.equal(getEffectiveShortcutCombo('copy-link'), 'Ctrl+Shift+L');
  assert.equal(getEffectiveShortcutCombo('rename'), 'F2');
  assert.equal(getEffectiveShortcutCombo('toggle-unread'), 'U');
  assert.equal(getEffectiveShortcutCombo('manage-tags'), 'T');
  assert.equal(getEffectiveShortcutCombo('fork'), 'Ctrl+Shift+B');
  assert.equal(getEffectiveShortcutCombo('toggle-archive'), 'Delete');

  // Conflict detection catches existing default shortcut
  const conflict = findShortcutConflict('command-palette', 'Ctrl+,', {});
  assert.equal(conflict?.id, 'open-settings');
  assert.equal(findShortcutConflict('command-palette', 'Ctrl+Shift+P', {}), null);

  // Customize command-palette & rename -> persists & takes real effect in resolvers!
  setCustomShortcut('command-palette', 'Ctrl+Shift+P');
  setCustomShortcut('rename', 'Alt+R');
  assert.deepEqual(loadCustomShortcuts(), {
    'command-palette': 'Ctrl+Shift+P',
    rename: 'Alt+R',
  });

  // Live global shortcut resolution honors customized key and stops matching old default
  assert.deepEqual(
    resolveGlobalShortcut({ key: 'p', code: 'KeyP', ctrlKey: true, shiftKey: true }),
    { type: 'command-palette' },
  );
  assert.equal(resolveGlobalShortcut({ key: 'k', ctrlKey: true }), null);

  // Live session shortcut resolution honors customized rename key
  assert.equal(
    resolveSessionKeyboardAction({ key: 'r', code: 'KeyR', altKey: true }),
    'rename',
  );
  assert.equal(resolveSessionKeyboardAction({ key: 'F2' }), null);

  // Single reset & reset all restore defaults
  resetCustomShortcut('rename');
  assert.equal(getEffectiveShortcutCombo('rename'), 'F2');
  assert.equal(resolveSessionKeyboardAction({ key: 'F2' }), 'rename');

  resetAllCustomShortcuts();
  assert.deepEqual(loadCustomShortcuts(), {});
  assert.deepEqual(resolveGlobalShortcut({ key: 'k', ctrlKey: true }), {
    type: 'command-palette',
  });

  // Render SettingsDrawer directly on shortcuts group and check all 3 scenario groups
  const drawerHtml = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u1', username: 'alice', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async (host: Host) => host,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'shortcuts',
    }),
  );

  assert.match(drawerHtml, /data-testid="settings-page-scroll"/);
  assert.match(drawerHtml, /data-testid="settings-page-intro"/);
  assert.match(drawerHtml, /data-testid="shortcuts-settings-panel"/);
  assert.match(drawerHtml, /data-testid="shortcuts-search-input"/);
  assert.match(drawerHtml, /data-testid="shortcuts-reset-all"/);
  assert.match(drawerHtml, /data-shortcut-group="navigation"/);
  assert.match(drawerHtml, /data-shortcut-group="conversation"/);
  assert.match(drawerHtml, /data-shortcut-group="workspace"/);
  assert.match(drawerHtml, /全局导航/);
  assert.match(drawerHtml, /对话操作/);
  assert.match(drawerHtml, /工作区与分屏/);
  assert.ok(SHORTCUT_DEFINITIONS.length >= 15);

  // Search filter narrows rendered shortcuts cleanly
  const filteredHtml = renderToStaticMarkup(
    createElement(ShortcutsSettingsPanel, { initialQuery: 'F2' }),
  );
  assert.match(filteredHtml, /data-shortcut-item="rename"/);
  assert.doesNotMatch(filteredHtml, /data-shortcut-item="command-palette"/);
  setLocale('en-US');
});

test('#22 & #26: 53-settings-overhaul.css enforces semantic tokens, zero literal colors, and zero static color transitions', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const rel = 'components/53-settings-overhaul.css';
  const raw = fs.readFileSync(path.join(stylesDir, rel), 'utf8');
  const lines = raw.split(/\r?\n/).length;
  assert.ok(lines <= 650, `${rel} must stay <= 650 lines (got ${lines})`);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'zero hex color literals');
  assert.equal(
    /\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean),
    false,
    'zero rgb/rgba/hsl/hsla color literals',
  );

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], `${rel} references undefined theme.css variables`);

  // Ensure every color/background-color/border-color transition lives inside :hover or :focus-visible rules only
  const blocks = clean.match(/[^{}]+\{[^{}]*\}/g) ?? [];
  for (const block of blocks) {
    const [selectorPart, bodyPart] = block.split('{');
    if (!bodyPart || !/\btransition\s*:/i.test(bodyPart)) continue;
    const isColorTransition = /(?:background|color|border)/i.test(
      bodyPart.match(/\btransition\s*:[^;]+/i)?.[0] ?? '',
    );
    if (isColorTransition) {
      assert.match(
        selectorPart,
        /:hover|:focus-visible/,
        `Static selector "${selectorPart.trim()}" must not declare color/bg/border transitions`,
      );
    }
  }

  // Verify layout measurements: 220px sidebar & widened 1240px content max-width (Issue #663)
  assert.match(clean, /grid-template-columns:\s*220px\s+minmax\(0,\s*1fr\)/);
  assert.match(clean, /max-width:\s*min\(1240px,\s*100%\)/);

  // Wave 16 visual polish: segmented controls keep single-line Chinese labels & allow group wrapping
  assert.match(clean, /\.project-rule-row \.segmented\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(clean, /\.project-rule-row \.segment\s*\{[^}]*flex-shrink:\s*0[^}]*white-space:\s*nowrap/);
  assert.match(clean, /\.settings-page \.settings-pref-row \.segment\s*\{[^}]*flex-shrink:\s*0[^}]*white-space:\s*nowrap/);

  // Wave 16 visual polish: SettingsDrawer resets right-hand scroll container to top on group switch
  const drawerSrc = fs.readFileSync(
    path.resolve(here, '../src/views/SettingsDrawer.tsx'),
    'utf8',
  );
  assert.match(drawerSrc, /scrollContainerRef\.current\.scrollTop\s*=\s*0/);
  assert.match(drawerSrc, /ref=\{scrollContainerRef\}/);
});
