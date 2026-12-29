import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { HostProviderCapability } from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import { quickComposeCanSend } from '../src/lib/quickCompose';
import { setLocale } from '../src/i18n/store';
import { QuickComposeView } from '../src/views/QuickComposeView';
import { QuickWindowHeader } from '../src/views/quickWindow/QuickWindowHeader';
import { QuickWindowHistoryDrawer } from '../src/views/quickWindow/QuickWindowHistoryDrawer';
import {
  QUICK_WINDOW_MAX_VISIBLE_TURNS,
  QuickWindowTranscript,
} from '../src/views/quickWindow/QuickWindowTranscript';
import {
  createQuickWindowTab,
  trimInactiveQuickWindowStores,
} from '../src/views/quickWindow/useQuickWindowTabs';
import { TranscriptStore } from '../src/lib/transcriptStore';
import {
  QuickWindowBootstrapErrorCard,
  QuickWindowLoadingSkeleton,
} from '../src/views/quickWindow/QuickWindowBootstrapCard';
import {
  DEFAULT_QUICK_WINDOW_SETTINGS,
  QuickWindowSettingsPanel,
  isValidGlobalHotkey,
  selectHotkeyDraft,
  shortcutStatusKind,
} from '../src/views/settings/quickWindow/QuickWindowSettingsPanel';
import { runQuickWindowAction } from '../src/lib/quickWindowDesktop';

test('#358 Tauri unit success is distinct from failed or unavailable IPC', async () => {
  assert.equal(await runQuickWindowAction(Promise.resolve(null)), true);
  assert.equal(await runQuickWindowAction(Promise.resolve(undefined)), true);
  assert.equal(await runQuickWindowAction(Promise.reject(new Error('command unavailable'))), false);
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const descriptor = (
  provider: HostProviderCapability['provider'],
  send: HostProviderCapability['capabilities']['send'],
): HostProviderCapability => ({
  hostId: 'host-1',
  provider,
  availability: 'available',
  runtimeStatus: 'online',
  version: null,
  probe: null,
  capabilities: {
    discover: 'supported',
    read: 'supported',
    stream: 'supported',
    send,
    interrupt: 'unsupported',
    approval: 'unsupported',
    fork: 'unsupported',
    slash: 'unknown',
    mention: 'unknown',
    terminal: 'unsupported',
  },
});

test('quick window can send through explicitly supported Codex, AGY, or Claude Code adapters', () => {
  assert.equal(quickComposeCanSend('codex', descriptor('codex', 'supported')), true);
  assert.equal(quickComposeCanSend('agy', descriptor('agy', 'supported')), true);
  assert.equal(quickComposeCanSend('claude-code', descriptor('claude-code', 'supported')), true);
  assert.equal(quickComposeCanSend('codex', descriptor('codex', 'unknown')), false);
  assert.equal(quickComposeCanSend('codex', descriptor('agy', 'supported')), false);
  assert.equal(quickComposeCanSend('claude-code', descriptor('claude-code', 'unsupported')), false);
  assert.equal(quickComposeCanSend(undefined, undefined), false);
});

test('hotkey validation requires a modifier and non-modifier key', () => {
  assert.equal(isValidGlobalHotkey('Ctrl+Shift+Space'), true);
  assert.equal(isValidGlobalHotkey('Alt+Space'), true);
  assert.equal(isValidGlobalHotkey('Meta+Space'), true);
  assert.equal(isValidGlobalHotkey('Ctrl+Alt+Space'), true);
  assert.equal(isValidGlobalHotkey('Ctrl+Space+K'), false);
  assert.equal(isValidGlobalHotkey('Space'), false);
  assert.equal(isValidGlobalHotkey(''), false);
});

test('desktop shortcut states distinguish registered, conflict, unavailable, and disabled', () => {
  assert.equal(
    shortcutStatusKind({ shortcut: 'Ctrl+Shift+Space', registered: true, error: null }),
    'registered',
  );
  assert.equal(
    shortcutStatusKind({
      shortcut: 'Ctrl+Shift+Space',
      registered: false,
      status: 'conflict',
      error: 'HotKey already registered by IME',
    }),
    'conflict',
  );
  assert.equal(
    shortcutStatusKind({
      shortcut: 'Ctrl+Shift+Space',
      registered: false,
      status: 'unavailable',
      error: 'desktop shell did not answer',
    }),
    'unavailable',
  );
  assert.equal(shortcutStatusKind(null), 'unknown');
});

test('every recommended preset updates the editable shortcut while remaining pending', () => {
  const base = { ...DEFAULT_QUICK_WINDOW_SETTINGS, enabled: false };
  for (const preset of ['Ctrl+Shift+Space', 'Alt+Space', 'Ctrl+Alt+Space', 'Ctrl+Shift+K']) {
    const next = selectHotkeyDraft(base, preset);
    assert.equal(next?.shortcut, preset);
    assert.equal(next?.enabled, true);
    assert.equal(next?.shortcut, preset);
  }
  assert.equal(selectHotkeyDraft(base, 'Space'), null);
  assert.equal(selectHotkeyDraft(base, 'Ctrl+Space+K'), null);
});

test('QuickWindowSettingsPanel renders hotkey recorder, behavior toggles, and temporary history', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    React.createElement(QuickWindowSettingsPanel, {
      autoLoad: false,
      hosts: [
        {
          id: 'local',
          name: 'Local Workstation',
          kind: 'local',
          baseUrl: null,
          sshTarget: null,
          status: 'online',
          enabled: true,
        },
      ],
      logicalProjects: [
        {
          id: 'proj-1',
          userId: 'u1',
          name: 'Sovrel App',
          createdAt: 1,
          updatedAt: 1,
          workspaces: [
            {
              id: 'ws-1',
              projectId: 'proj-1',
              hostId: 'local',
              cwd: '/repo/sovrel',
              branch: 'main',
              kind: 'checkout',
              parentWorkspaceId: null,
            },
          ],
        },
      ],
      shortcutStatus: {
        shortcut: 'Ctrl+Shift+Space',
        registered: true,
        error: null,
      },
      initialSettings: DEFAULT_QUICK_WINDOW_SETTINGS,
      initialHistory: [
        {
          identityKey: 'local:codex:qw-1',
          hostId: 'local',
          hostName: 'Local Workstation',
          provider: 'codex',
          sessionId: 'qw-1',
          title: 'Quick question about Tauri',
          preview: 'How to configure global shortcuts?',
          updatedAt: Date.now(),
          tags: [],
        },
      ],
    }),
  );

  assert.match(html, /data-settings-section="quick-window-hotkey"/);
  assert.match(html, /data-settings-section="quick-window-behavior"/);
  assert.match(html, /data-settings-section="quick-window-history"/);
  assert.match(html, /Ctrl\+Shift\+Space/);
  assert.match(html, /Quick question about Tauri/);
  assert.match(html, /Move to Project/);
});

test('QuickWindowSettingsPanel exposes explicit apply/check actions and a conflict recovery path', () => {
  setLocale('en-US');
  configureDesktopBridge({
    ...createBrowserDesktopBridge(),
    hasNativeShell: true,
  });
  const html = renderToStaticMarkup(
    React.createElement(QuickWindowSettingsPanel, {
      autoLoad: false,
      shortcutStatus: {
        shortcut: 'Ctrl+Shift+Space',
        registered: false,
        status: 'conflict',
        error: 'HotKey already registered by IME',
      },
      initialSettings: DEFAULT_QUICK_WINDOW_SETTINGS,
      initialHistory: [],
    }),
  );
  assert.match(html, /data-qw-hotkey-apply="true"/);
  assert.match(html, /Apply shortcut/);
  assert.match(html, /Check status/);
  assert.match(html, /Restore default/);
  assert.match(html, /already registered by IME/);
  configureDesktopBridge(createBrowserDesktopBridge());
});

test('QuickWindowHeader, QuickWindowHistoryDrawer, and QuickComposeView render cleanly under SSR', () => {
  setLocale('en-US');
  const headerHtml = renderToStaticMarkup(
    React.createElement(QuickWindowHeader, {
      mode: 'temporary',
      effectiveProvider: 'claude-code',
      pinned: true,
      expanded: false,
      historyOpen: false,
      hasSelectedSession: true,
      onToggleHistory: () => undefined,
      onNewChat: () => undefined,
      onToggleExpand: () => undefined,
      onTogglePin: () => undefined,
      onOpenInMain: () => undefined,
      onHide: () => undefined,
    }),
  );
  assert.match(headerHtml, /Ephemeral/);
  assert.match(headerHtml, /data-qw-drag-spacer="true"/);
  assert.match(headerHtml, /data-qw-pin-btn="true"/);
  assert.match(headerHtml, /aria-pressed="true"/);

  const drawerHtml = renderToStaticMarkup(
    React.createElement(QuickWindowHistoryDrawer, {
      open: true,
      tab: 'temporary',
      search: '',
      loading: false,
      warning: '',
      ephemeralItems: [
        {
          identityKey: 'local:claude-code:claude:s1',
          hostId: 'local',
          hostName: 'Local',
          provider: 'claude-code',
          sessionId: 'claude:s1',
          title: 'Temp Claude Chat',
          preview: 'Hello',
          updatedAt: Date.now(),
          tags: [],
        },
      ],
      projectSessions: [],
      hosts: [],
      selectedIdentityKey: null,
      onTabChange: () => undefined,
      onSearchChange: () => undefined,
      onSelectTemporary: () => undefined,
      onSelectProjectSession: () => undefined,
      onOpenInMain: () => undefined,
    }),
  );
  assert.match(drawerHtml, /Temp Claude Chat/);
  assert.match(drawerHtml, /Project Chats \(0\)/);

  const viewHtml = renderToStaticMarkup(
    React.createElement(QuickComposeView, {
      user: { id: 'u1', username: 'alice', role: 'admin' },
      promptTemplates: [],
    }),
  );
  assert.match(viewHtml, /quick-compose--compact/);
  assert.match(viewHtml, /data-qw-mode="temporary"/);
  assert.doesNotMatch(viewHtml, /data-qw-tabbar="true"/);
  assert.match(viewHtml, /data-qw-popover-anchor="true"/);
  assert.match(viewHtml, /data-qw-project-trigger="true"/);
  assert.match(viewHtml, /composer-model-effort-trigger/);
  assert.match(viewHtml, /data-qw-capture-btn="true"/);
  assert.match(viewHtml, /composer-input-reuse-trigger/);
  assert.doesNotMatch(viewHtml, /data-testid="composer-input-reuse-popover"/);
});

test('Quick Window CSS files use only theme tokens with zero color literals or static transitions', () => {
  for (const rel of [
    'src/styles/components/02-quick-compose.css',
    'src/styles/components/71-quick-window-settings.css',
    'src/styles/components/88-quick-window-redesign.css',
    'src/styles/components/89-visual-evolution.css',
  ]) {
    const css = readFileSync(join(ROOT, rel), 'utf8');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${rel} contains hex color literal`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, `${rel} contains rgb/hsl literal`);
    assert.equal(/\btransition\s*:/i.test(css), false, `${rel} contains static transition`);
  }
  const quickCss = readFileSync(join(ROOT, 'src/styles/components/02-quick-compose.css'), 'utf8');
  assert.equal(/user-select\s*:\s*none/i.test(quickCss), false, 'quick-compose header must remain selectable');
  assert.match(quickCss, /\.quick-compose__result-main strong\s*\{[^}]*font-size:\s*var\(--fs-sm\)/);
  assert.match(quickCss, /\.quick-window__popover-anchor\s*\{[^}]*bottom:\s*calc\(100% \+ 6px\)/);
});

test('Issue 611 QuickWindowHeader renders HostStatusDot and bootstrap skeleton/error cards render cleanly', () => {
  setLocale('en-US');
  const headerHtml = renderToStaticMarkup(
    React.createElement(QuickWindowHeader, {
      mode: 'temporary',
      effectiveProvider: 'codex',
      hostName: 'Local Windows',
      hostStatus: 'online',
      pinned: false,
      expanded: false,
      historyOpen: false,
      hasSelectedSession: false,
      onToggleHistory: () => undefined,
      onNewChat: () => undefined,
      onToggleExpand: () => undefined,
      onTogglePin: () => undefined,
      onOpenInMain: () => undefined,
      onHide: () => undefined,
    }),
  );
  assert.match(headerHtml, /data-testid="host-status-dot"/);
  assert.match(headerHtml, /data-host-status="online"/);
  assert.match(headerHtml, /Local Windows/);

  const skeletonHtml = renderToStaticMarkup(React.createElement(QuickWindowLoadingSkeleton));
  assert.match(skeletonHtml, /data-qw-loading-skeleton="true"/);
  assert.match(skeletonHtml, /role="status"/);

  const errorHtml = renderToStaticMarkup(
    React.createElement(QuickWindowBootstrapErrorCard, {
      message: 'Gateway restarting',
      onRetry: () => undefined,
    }),
  );
  assert.match(errorHtml, /data-qw-bootstrap-error="true"/);
  assert.match(errorHtml, /role="alert"/);
  assert.match(errorHtml, /Gateway restarting/);
});

test('#588 requestWithTimeout honors external abort without misreporting 504 timeout', async () => {
  const { ApiError, configureHubClient, createHubClient, requestWithTimeout } = await import(
    '../src/lib/api/core'
  );
  configureHubClient(
    createHubClient({
      fetcher: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        }),
    }),
  );

  const external = new AbortController();
  const promise = requestWithTimeout('/quick-window/bootstrap', { signal: external.signal }, 5_000);
  external.abort();
  await assert.rejects(
    promise,
    (err: unknown) => !(err instanceof ApiError && err.status === 504),
  );
  configureHubClient(createHubClient());
});

test('#588 shared speed stream deduplicates concurrent subscribers and releases on detach', async () => {
  const { configureHubClient, createHubClient } = await import('../src/lib/api/core');
  const { resetSharedSpeedStreamForTest, subscribeSharedSpeedStream } = await import(
    '../src/lib/usageSpeedStream'
  );
  let openCount = 0;
  let abortedCount = 0;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = globalThis;
  configureHubClient(
    createHubClient({
      fetcher: (url, init) => {
        if (String(url).includes('/usage/speed/stream')) {
          openCount += 1;
          init?.signal?.addEventListener('abort', () => {
            abortedCount += 1;
          });
          const body = new ReadableStream<Uint8Array>({
            start() {
              /* stay open until aborted */
            },
          });
          return Promise.resolve(
            new Response(body, {
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
            }),
          );
        }
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
    }),
  );

  try {
    const unsub1 = subscribeSharedSpeedStream({ onSnapshot: () => undefined });
    const unsub2 = subscribeSharedSpeedStream({ onSnapshot: () => undefined });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(openCount, 1);
    unsub1();
    assert.equal(abortedCount, 0);
    unsub2();
    assert.equal(abortedCount, 1);
  } finally {
    resetSharedSpeedStreamForTest();
    configureHubClient(createHubClient());
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  }
});

test('trimInactiveQuickWindowStores clears idle inactive stores and orphans while preserving active and sending tabs', () => {
  const defaults = { mode: 'temporary' as const, project: null, provider: 'auto' as const };
  const activeTab = createQuickWindowTab(defaults, { id: 'tab-active', sending: false });
  const idleTab = createQuickWindowTab(defaults, { id: 'tab-idle', sending: false });
  const sendingTab = createQuickWindowTab(defaults, { id: 'tab-sending', sending: true });

  const makePopulatedStore = (prefix: string) => {
    const store = new TranscriptStore();
    store.applyTurn({
      id: `${prefix}-t1`,
      status: 'completed',
      startedAt: 1,
      completedAt: 2,
      items: [{ id: `${prefix}-i1`, type: 'user_message', text: 'hello' }],
    });
    return store;
  };

  const stores = new Map<string, TranscriptStore>([
    ['tab-active', makePopulatedStore('a')],
    ['tab-idle', makePopulatedStore('i')],
    ['tab-sending', makePopulatedStore('s')],
    ['tab-orphan', makePopulatedStore('o')],
  ]);

  const trimmed = trimInactiveQuickWindowStores(
    stores,
    [activeTab, idleTab, sendingTab],
    'tab-active',
  );

  assert.equal(trimmed, 2);
  assert.equal(stores.has('tab-orphan'), false);
  assert.equal(stores.get('tab-idle')?.getStructure().length, 0);
  assert.equal(stores.get('tab-active')?.getStructure().length, 1);
  assert.equal(stores.get('tab-sending')?.getStructure().length, 1);
});

test('QuickWindowTranscript renders at most QUICK_WINDOW_MAX_VISIBLE_TURNS newest turns', () => {
  setLocale('en-US');
  const store = new TranscriptStore();
  const total = QUICK_WINDOW_MAX_VISIBLE_TURNS + 15;
  const turns = Array.from({ length: total }, (_, idx) => ({
    id: `qw-turn-${idx}`,
    status: 'completed' as const,
    startedAt: idx,
    completedAt: idx + 1,
    items: [{ id: `qw-item-${idx}`, type: 'user_message', text: `MSG_MARKER_${idx}` }],
  }));
  store.reset(turns);

  const html = renderToStaticMarkup(
    React.createElement(QuickWindowTranscript, {
      expanded: true,
      hidden: false,
      session: null,
      store,
      structure: store.getStructure(),
      onInterrupt: () => undefined,
    }),
  );

  assert.equal(html.includes('MSG_MARKER_0'), false);
  assert.equal(html.includes('MSG_MARKER_14'), false);
  assert.equal(html.includes('MSG_MARKER_15'), true);
  assert.equal(html.includes(`MSG_MARKER_${total - 1}`), true);
});

test('#662 globalHotkeyFromKeyboardEvent preserves Win and F13-F24 and settings render Copilot + process model copy', async () => {
  const { comboFromKeyboardEvent, globalHotkeyFromKeyboardEvent } = await import(
    '../src/lib/customShortcuts'
  );
  const { isWindowsCopilotShortcut } = await import(
    '../src/views/settings/quickWindow/quickWindowHelpers'
  );
  const { zhCN } = await import('../src/i18n/locales/zh-CN');
  const { enUS } = await import('../src/i18n/locales/en-US');

  assert.equal(
    globalHotkeyFromKeyboardEvent({ key: 'F23', code: 'F23', metaKey: true, shiftKey: true }),
    'Win+Shift+F23',
  );
  assert.equal(
    globalHotkeyFromKeyboardEvent({ key: 'f24', ctrlKey: true, shiftKey: true }),
    'Ctrl+Shift+F24',
  );
  // In-app shortcut combo recording retains Ctrl mapping for metaKey.
  assert.equal(
    comboFromKeyboardEvent({ key: 'k', code: 'KeyK', metaKey: true }),
    'Ctrl+K',
  );

  assert.equal(isWindowsCopilotShortcut('Win+Shift+F23'), true);
  assert.equal(isWindowsCopilotShortcut('super+shift+f23'), true);
  assert.equal(isWindowsCopilotShortcut('Meta+Shift+F23'), true);
  assert.equal(isWindowsCopilotShortcut('Ctrl+Shift+F23'), false);
  assert.equal(isWindowsCopilotShortcut('Win+Shift+F24'), false);

  setLocale('en-US');
  const html = renderToStaticMarkup(
    React.createElement(QuickWindowSettingsPanel, {
      autoLoad: false,
      initialSettings: { ...DEFAULT_QUICK_WINDOW_SETTINGS, shortcut: 'Win+Shift+F23' },
      initialHistory: [],
    }),
  );
  assert.match(html, /data-qw-copilot-hint="true"/);
  assert.match(html, /qw-hotkey-hint--warn/);
  assert.match(html, /ERROR_HOTKEY_ALREADY_REGISTERED \/ 1409/);
  assert.match(html, /Remember last used \(fallback to first ready\)/);
  assert.match(html, /data-qw-process-model-note="true"/);
  assert.match(html, /Only one Gateway process stays resident/);

  for (const key of [
    'settings.quickWindow.copilotHint',
    'settings.quickWindow.copilotWarning',
    'settings.quickWindow.defaultProviderHint',
    'settings.quickWindow.processModelNote',
  ]) {
    assert.ok((zhCN as Record<string, string>)[key], `zh missing ${key}`);
    assert.ok((enUS as Record<string, string>)[key], `en missing ${key}`);
  }
});

test('#662 providerPreference remembers last used Agent on auto mode and respects explicit pin', async () => {
  const {
    LAST_QUICK_WINDOW_PROVIDER_KEY,
    readLastUsedQuickWindowProvider,
    rememberLastUsedQuickWindowProvider,
    resolveQuickWindowEffectiveProvider,
  } = await import('../src/views/quickWindow/providerPreference');

  const backing = new Map<string, string>();
  const storage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
  };
  assert.equal(readLastUsedQuickWindowProvider(storage), null);
  rememberLastUsedQuickWindowProvider('claude-code', storage);
  assert.equal(backing.get(LAST_QUICK_WINDOW_PROVIDER_KEY), 'claude-code');
  assert.equal(readLastUsedQuickWindowProvider(storage), 'claude-code');

  const host = {
    id: 'host-1',
    name: 'win',
    kind: 'local' as const,
    baseUrl: null,
    sshTarget: null,
    status: 'online' as const,
    enabled: true,
    providers: ['codex', 'agy', 'claude-code'] as const,
  };
  const caps = [
    descriptor('codex', 'supported'),
    descriptor('agy', 'supported'),
    descriptor('claude-code', 'supported'),
  ];

  // Auto mode honors last used provider instead of unconditionally picking codex.
  assert.equal(
    resolveQuickWindowEffectiveProvider({
      selectedProvider: 'auto',
      lastUsedProvider: 'claude-code',
      targetHost: host,
      targetHostId: 'host-1',
      capabilities: caps,
    }),
    'claude-code',
  );
  // Falls back to first ready when remembered provider is unsupported.
  assert.equal(
    resolveQuickWindowEffectiveProvider({
      selectedProvider: 'auto',
      lastUsedProvider: 'claude-code',
      targetHost: host,
      targetHostId: 'host-1',
      capabilities: [descriptor('codex', 'supported'), descriptor('claude-code', 'unsupported')],
    }),
    'codex',
  );
  // Explicit pin overrides remembered provider.
  assert.equal(
    resolveQuickWindowEffectiveProvider({
      selectedProvider: 'agy',
      lastUsedProvider: 'claude-code',
      targetHost: host,
      targetHostId: 'host-1',
      capabilities: caps,
    }),
    'agy',
  );

  // theme.css guards root horizontal overscroll to prevent swipe navigation.
  const themeCss = readFileSync(join(ROOT, 'src/styles/theme.css'), 'utf8');
  assert.match(themeCss, /html,\s*body\s*\{[^}]*overscroll-behavior-x:\s*none;/);
});
