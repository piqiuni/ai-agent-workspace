import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Compass } from 'lucide-react';
import { setLocale, translate } from '../src/i18n/store';
import type { KeyValueStore } from '../src/lib/desktop';
import type { SessionSummary } from '../src/lib/api';
import {
  DEFAULT_PINNED_ACTIVITY_IDS,
  PINNED_ACTIVITIES_STORAGE_KEY,
  loadPinnedActivitiesPref,
  savePinnedActivitiesPref,
  togglePinnedActivityPref,
} from '../src/lib/pluginPrefs';

Object.assign(globalThis, { React });

const {
  BUILT_IN_ACTIVITIES,
  createActivityRegistry,
  orderActivitiesForShortcuts,
  partitionActivitiesByPinned,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar, formatActivityShortcut } = await import(
  '../src/views/shell/ActivityBar'
);
const { ActivityMorePopover } = await import(
  '../src/views/shell/ActivityMorePopover'
);
const { GlobalTopBar } = await import('../src/views/shell/GlobalTopBar');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');
const {
  WorkspaceTabBar,
  filterGhostWorkspaceTabs,
  isGhostWorkspaceTab,
} = await import('../src/components/WorkspaceTabBar');
const { WorkspaceSessionTabBar } = await import(
  '../src/views/workspace/WorkspaceSessionTabBar'
);
const { buildWorkspaceTabItems } = await import(
  '../src/views/console/consoleViewModel'
);

const here = path.dirname(fileURLToPath(import.meta.url));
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

test('default pinned activities partition 5 primary + 6 secondary domains and persist pin/unpin under sovrel.ui.pinnedActivities', () => {
  assert.equal(PINNED_ACTIVITIES_STORAGE_KEY, 'sovrel.ui.pinnedActivities');
  assert.deepEqual(
    [...DEFAULT_PINNED_ACTIVITY_IDS],
    ['sessions', 'workspaces', 'plan', 'models', 'meetings'],
  );

  const storage = makeStorage();
  assert.deepEqual(loadPinnedActivitiesPref(storage), [
    'sessions',
    'workspaces',
    'plan',
    'models',
    'meetings',
  ]);

  // Corrupt JSON safely falls back to defaults.
  storage.setItem(PINNED_ACTIVITIES_STORAGE_KEY, '{not-json');
  assert.deepEqual(loadPinnedActivitiesPref(storage), [
    'sessions',
    'workspaces',
    'plan',
    'models',
    'meetings',
  ]);

  // Pin a secondary domain (`usage`) and unpin a primary domain (`meetings`).
  const afterPin = togglePinnedActivityPref('usage', storage);
  assert.ok(afterPin.includes('usage'));
  assert.equal(
    storage.getItem(PINNED_ACTIVITIES_STORAGE_KEY),
    JSON.stringify(afterPin),
  );
  const afterUnpin = togglePinnedActivityPref('meetings', storage);
  assert.equal(afterUnpin.includes('meetings'), false);
  assert.deepEqual(loadPinnedActivitiesPref(storage), afterUnpin);

  // Explicit empty array stays empty rather than silently reverting.
  savePinnedActivitiesPref([], storage);
  assert.deepEqual(loadPinnedActivitiesPref(storage), []);

  // Partition built-in activities into 5 pinned + 6 overflow.
  const partitioned = partitionActivitiesByPinned(
    BUILT_IN_ACTIVITIES,
    DEFAULT_PINNED_ACTIVITY_IDS,
    'sessions',
  );
  assert.deepEqual(
    partitioned.pinned.map((entry) => entry.id),
    ['sessions', 'workspaces', 'plan', 'models', 'meetings'],
  );
  assert.deepEqual(
    partitioned.overflow.map((entry) => entry.id),
    ['orchestrate', 'nodes', 'extensions', 'usage', 'schedules', 'image-studio'],
  );
  assert.equal(partitioned.activeOverflow, null);

  // Shortcut ordering aligns pinned slots first (Alt+1..Alt+5), then overflow (Alt+6..Alt+9).
  const ordered = orderActivitiesForShortcuts(
    BUILT_IN_ACTIVITIES,
    DEFAULT_PINNED_ACTIVITY_IDS,
  );
  assert.deepEqual(
    ordered.slice(0, 9).map((entry) => entry.id),
    [
      'sessions',
      'workspaces',
      'plan',
      'models',
      'meetings',
      'orchestrate',
      'nodes',
      'extensions',
      'usage',
    ],
  );
});

test('ActivityBar renders 5 pinned icons, More overflow trigger, active unpinned indicator, dynamic extension reachability, and Inbox+Settings-only footer', () => {
  setLocale('en-US');
  const registry = createActivityRegistry();
  registry.register({
    id: 'custom-radar',
    label: 'Radar',
    icon: Compass,
    order: 25,
  });
  const list = registry.list();

  const barHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: list,
      activeActivity: 'sessions',
      pinnedIds: DEFAULT_PINNED_ACTIVITY_IDS,
      onSelectActivity: () => {},
      attentionCount: 2,
      inboxLabel: 'Approval inbox (2)',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );

  // Exactly 5 pinned buttons + More trigger in nav (no overflow built-in IDs directly in bar).
  assert.equal((barHtml.match(/data-activity-id="/g) ?? []).length, 5);
  assert.match(barHtml, /data-activity-id="sessions"[^>]*data-shortcut="Alt\+1"/);
  assert.match(barHtml, /data-activity-id="workspaces"[^>]*data-shortcut="Alt\+2"/);
  assert.match(barHtml, /data-activity-id="plan"[^>]*data-shortcut="Alt\+3"/);
  assert.match(barHtml, /data-activity-id="models"[^>]*data-shortcut="Alt\+4"/);
  assert.match(barHtml, /data-activity-id="meetings"[^>]*data-shortcut="Alt\+5"/);
  assert.match(barHtml, /data-testid="activity-bar-more"/);
  assert.match(barHtml, /activity-bar__more-dot/);
  assert.doesNotMatch(barHtml, /data-activity-id="orchestrate"/);
  assert.doesNotMatch(barHtml, /data-activity-id="custom-radar"/);

  // Footer strictly contains only Inbox + Settings.
  const footerMatch = barHtml.match(/<div class="activity-bar__footer"[\s\S]*?<\/div>/);
  assert.ok(footerMatch, 'footer must exist');
  assert.equal((footerMatch[0].match(/data-activity-action="/g) ?? []).length, 2);
  assert.match(footerMatch[0], /data-activity-action="inbox"/);
  assert.match(footerMatch[0], /data-activity-action="settings"/);

  // Active unpinned activity stays clearly indicated as a transient item + active-overflow marker on More.
  const activeOverflowHtml = renderToStaticMarkup(
    createElement(ActivityBar, {
      activities: list,
      activeActivity: 'orchestrate',
      pinnedIds: DEFAULT_PINNED_ACTIVITY_IDS,
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(
    activeOverflowHtml,
    /data-activity-id="orchestrate"[^>]*data-activity-transient="true"[^>]*aria-current="page"/,
  );
  assert.match(activeOverflowHtml, /data-active-overflow="orchestrate"/);

  // ActivityMorePopover exposes icon, label, shortcut hint, extension badge, and pin/unpin toggles.
  const { pinned, overflow } = partitionActivitiesByPinned(
    list,
    DEFAULT_PINNED_ACTIVITY_IDS,
    'orchestrate',
  );
  const popoverHtml = renderToStaticMarkup(
    createElement(ActivityMorePopover, {
      pinned,
      overflow,
      activeActivity: 'orchestrate',
      formatShortcut: formatActivityShortcut,
      onSelectActivity: () => {},
      onTogglePin: () => {},
      onClose: () => {},
    }),
  );
  assert.match(popoverHtml, /data-testid="activity-more-popover"/);
  assert.match(popoverHtml, /data-testid="activity-more-overflow-section"/);
  assert.match(popoverHtml, /data-testid="activity-more-pinned-section"/);
  assert.match(popoverHtml, /data-more-activity-id="orchestrate"[^>]*data-pinned="false"/);
  assert.match(popoverHtml, /data-more-activity-id="custom-radar"[^>]*data-pinned="false"/);
  assert.match(popoverHtml, /activity-more-popover__ext-badge[^>]*>Extension</);
  assert.match(popoverHtml, /Alt\+6/);
  assert.match(popoverHtml, /data-activity-pin-toggle="orchestrate"[^>]*aria-pressed="false"/);
  assert.match(popoverHtml, /data-activity-pin-toggle="sessions"[^>]*aria-pressed="true"/);

  // zh-CN localized labels work cleanly.
  setLocale('zh-CN');
  const zhPopoverHtml = renderToStaticMarkup(
    createElement(ActivityMorePopover, {
      pinned,
      overflow,
      activeActivity: 'sessions',
      formatShortcut: formatActivityShortcut,
      onSelectActivity: () => {},
      onTogglePin: () => {},
      onClose: () => {},
    }),
  );
  assert.match(zhPopoverHtml, /更多功能/);
  assert.match(zhPopoverHtml, /已固定到导航栏/);
  assert.match(zhPopoverHtml, /规划与编排/);
  assert.match(zhPopoverHtml, /扩展/);
  setLocale('en-US');
});

test('GlobalTopBar deduplicates redundant Workspace / 工作区 / Workspaces breadcrumbs', () => {
  setLocale('en-US');
  const enDup = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: 'Sessions',
      contextLabel: 'Workspace',
    }),
  );
  assert.doesNotMatch(enDup, /global-top-bar__context/);

  const enWsDup = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: 'Workspace Chat',
      contextLabel: 'Workspaces',
    }),
  );
  assert.doesNotMatch(enWsDup, /global-top-bar__context/);

  const enReal = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: 'Sessions',
      contextLabel: 'ai-agent-workspace',
    }),
  );
  assert.match(enReal, /global-top-bar__context[^>]*>ai-agent-workspace</);

  setLocale('zh-CN');
  const zhDup = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: '原生会话',
      contextLabel: '工作区',
    }),
  );
  assert.doesNotMatch(zhDup, /global-top-bar__context/);

  const zhWsDup = renderToStaticMarkup(
    createElement(GlobalTopBar, {
      domainLabel: '工作区对话',
      contextLabel: '工作区',
    }),
  );
  assert.doesNotMatch(zhWsDup, /global-top-bar__context/);
  setLocale('en-US');
});

test('ghost Untitled session / 未命名会话 tabs are suppressed on empty start state while real sessions and drafts stay visible', () => {
  const tEn = (key: Parameters<typeof translate>[1]) => translate('en-US', key);
  const tZh = (key: Parameters<typeof translate>[1]) => translate('zh-CN', key);

  // buildWorkspaceTabItems drops unindexed agent tabs instead of emitting phantom "Untitled session" entries.
  const built = buildWorkspaceTabItems({
    views: [
      {
        tab: {
          id: 'agent:h1:ghost',
          kind: 'agent',
          hostId: 'h1',
          sessionId: 'ghost',
          lastActiveAt: 1,
        },
        validity: 'missing',
        dormant: true,
      },
      {
        tab: {
          id: 'agent:h1:real-untitled',
          kind: 'agent',
          hostId: 'h1',
          sessionId: 'real-untitled',
          lastActiveAt: 2,
        },
        validity: 'live',
        dormant: false,
      },
    ],
    tabSessionsByHost: new Map([
      [
        'h1',
        [
          {
            id: 'real-untitled',
            hostId: 'h1',
            title: '',
            status: 'idle',
          } as SessionSummary,
        ],
      ],
    ]),
    services: [],
    selectedSessionId: null,
    approvals: [],
    t: tZh,
  });
  assert.deepEqual(
    built.map((item) => item.id),
    ['agent:h1:real-untitled'],
  );

  // Helper suppresses ghost agent tabs with null/missing session and keeps drafts & real sessions.
  const sampleItems = [
    {
      id: 'agent:h1:ghost-zh',
      kind: 'agent' as const,
      title: '未命名会话',
      running: false,
      approval: false,
      dormant: true,
      session: null,
    },
    {
      id: 'agent:h1:ghost-en',
      kind: 'agent' as const,
      title: 'Untitled session',
      running: false,
      approval: false,
      dormant: false,
    },
    {
      id: 'draft:new-1',
      kind: 'agent' as const,
      title: 'New chat',
      running: false,
      approval: false,
      dormant: false,
    },
    {
      id: 'agent:h1:real-1',
      kind: 'agent' as const,
      title: 'Untitled session',
      running: false,
      approval: false,
      dormant: false,
      session: { id: 'real-1', hostId: 'h1', title: '', status: 'idle' } as SessionSummary,
    },
  ];
  assert.equal(isGhostWorkspaceTab(sampleItems[0], tZh), true);
  assert.equal(isGhostWorkspaceTab(sampleItems[1], tEn), true);
  assert.equal(isGhostWorkspaceTab(sampleItems[2], tEn), false);
  assert.equal(isGhostWorkspaceTab(sampleItems[3], tEn), false);
  assert.deepEqual(
    filterGhostWorkspaceTabs(sampleItems, tZh).map((item) => item.id),
    ['draft:new-1', 'agent:h1:real-1'],
  );

  // Empty WorkspaceTabBar & WorkspaceSessionTabBar suppress ghost tab rows completely.
  setLocale('zh-CN');
  const tabBarHtml = renderToStaticMarkup(
    createElement(WorkspaceTabBar, {
      items: [sampleItems[0]],
      activeId: null,
      compact: false,
      onSelect: () => {},
      onClose: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.doesNotMatch(tabBarHtml, /未命名会话/);
  assert.match(tabBarHtml, /没有打开的标签/);

  const sessionTabBarHtml = renderToStaticMarkup(
    createElement(WorkspaceSessionTabBar, {
      workspaceName: 'win',
      workspaceKey: 'h1::/repo',
      items: [sampleItems[0]],
      activeId: null,
      compact: false,
      workspaceSessions: [],
      onSelect: () => {},
      onClose: () => {},
      onSelectWorkspaceSession: () => {},
      onNewSession: () => {},
    }),
  );
  assert.doesNotMatch(sessionTabBarHtml, /未命名会话/);
  assert.match(sessionTabBarHtml, /当前工作区暂无已打开的对话标签/);
  setLocale('en-US');
});

test('WorkspaceHeader consolidates right toolbar to primary toggles + overflow menu', () => {
  setLocale('en-US');
  const closedHtml = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'changes',
      inspectorOpen: false,
      onInspector: () => {},
      onToggleSplit: () => {},
      splitActive: false,
    }),
  );
  assert.match(closedHtml, /data-testid="workspace-header-split"/);
  assert.match(closedHtml, /data-inspector-mode="changes"/);
  assert.match(closedHtml, /data-inspector-mode="terminal"/);
  assert.match(closedHtml, /data-testid="workspace-header-more"/);
  assert.doesNotMatch(closedHtml, /data-inspector-mode="git"/);
  assert.doesNotMatch(closedHtml, /data-inspector-mode="preview"/);
  assert.doesNotMatch(closedHtml, /data-inspector-mode="worker"/);
  assert.doesNotMatch(closedHtml, /data-testid="workspace-header-more-menu"/);

  const openHtml = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'changes',
      inspectorOpen: false,
      defaultMoreOpen: true,
      onInspector: () => {},
    }),
  );
  assert.match(openHtml, /data-testid="workspace-header-more-menu"/);
  assert.match(openHtml, /data-inspector-menu-mode="git"/);
  assert.match(openHtml, /data-inspector-menu-mode="preview"/);
  assert.match(openHtml, /data-inspector-menu-mode="worker"/);
  assert.match(openHtml, /Ctrl\+K/);
});

test('85-activity-overflow-chrome.css uses zero color literals, valid theme vars, and <= 800 lines', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const css = fs.readFileSync(
    path.join(stylesDir, 'components/85-activity-overflow-chrome.css'),
    'utf8',
  );
  assert.ok(css.split(/\r?\n/).length <= 800);
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'zero hex colors');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'zero rgb/hsl colors');
  assert.equal(
    /transition\s*:[^;]*(?:color|background-color)/i.test(clean),
    false,
    'zero static color/background-color transitions',
  );
  assert.equal(/backdrop-filter\s*:\s*blur/i.test(clean), false, 'zero backdrop blur');

  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );
  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'all vars must exist in theme.css');
});
