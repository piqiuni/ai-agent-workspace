import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale, tNow } from '../src/i18n/store';
import '../src/i18n/dialogCatalogs';
import '../src/i18n/settingsCatalogs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import type { Host, SshConfigCandidate, User } from '../src/lib/api';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });

const { BUILT_IN_ACTIVITIES } = await import('../src/views/shell/activityRegistry');
const { ActivityShell } = await import('../src/views/shell/ActivityShell');
const { ConsoleDialogs, preloadConsoleDialogs } = await import(
  '../src/views/console/ConsoleDialogs'
);
const { ConsoleDialogsHost } = await import('../src/views/console/ConsoleDialogsHost');
const { TerminalPanel, shouldMountTerminalSurface } = await import(
  '../src/components/TerminalPanel'
);
const {
  LazyPanel,
  clearLazyPanelCache,
  getCachedLazyPanel,
  preloadLazyPanel,
} = await import('../src/components/LazyPanel');
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { ConnectionModeCards } = await import(
  '../src/views/hostDialog/ConnectionModeCards'
);
const { SshImportPanel } = await import('../src/views/hostDialog/SshImportPanel');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

const TEST_USER: User = { id: 'u1', username: 'alice', role: 'admin' };
const TEST_HOST: Host = {
  id: 'h1',
  name: 'Local workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  sshTarget: null,
  sshPort: null,
  sshKeyPath: null,
  sshKnownHostsPath: null,
  codexSshTransport: null,
  wsUrl: null,
  codexHome: null,
  codexBin: null,
  claudeBin: null,
  agyBin: null,
  claudeHome: null,
  proxySocket: null,
  serverVersion: null,
  lastSeenAt: null,
  error: null,
  errorKind: null,
  lastErrorAt: null,
  configRevision: 1,
};

function installMockDom() {
  const storage = new Map<string, string>();
  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      dataset: {},
      style: { colorScheme: '', setProperty: () => {} },
    },
    querySelector: () => null,
  };
  configureDesktopBridge(
    createBrowserDesktopBridge({
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    } as unknown as Window),
  );
  return () => {
    configureDesktopBridge(createBrowserDesktopBridge());
    if (prevDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
  };
}

function makeBaseDialogProps(
  overrides: Partial<Parameters<typeof ConsoleDialogs>[0]> = {},
): Parameters<typeof ConsoleDialogs>[0] {
  return {
    user: TEST_USER,
    hosts: [TEST_HOST],
    logicalProjects: [],
    workspaces: [],
    provider: 'codex',
    session: null,
    selectedHostId: TEST_HOST.id,
    selectedSessionId: null,
    selectedForkOrigin: null,
    attention: null,
    hostDialog: null,
    newSessionOpen: false,
    newSessionProjectId: null,
    settingsOpen: false,
    projectImportOpen: false,
    inboxOpen: false,
    tasksOpen: false,
    delegationReview: null,
    delegationComposeOpen: false,
    servicesOpen: false,
    forkDialog: null,
    setHostDialog: () => {},
    setNewSessionOpen: () => {},
    setNewSessionProjectId: () => {},
    setSettingsOpen: () => {},
    setProjectImportOpen: () => {},
    setInboxOpen: () => {},
    setTasksOpen: () => {},
    setDelegationReview: () => {},
    setDelegationComposeOpen: () => {},
    setServicesOpen: () => {},
    setForkDialog: () => {},
    setHosts: () => {},
    setLogicalProjects: () => {},
    setClaudeCapabilityReload: () => {},
    setSelectedHostId: () => {},
    setSelectedSessionId: () => {},
    setProvider: () => {},
    setHostFilter: () => {},
    setSession: () => {},
    setDrawerOpen: () => {},
    setError: () => {},
    setSessionsByHost: () => {},
    setAttention: () => {},
    openNewSession: () => {},
    refreshAfterProjectImport: () => {},
    setHostEnabled: async (host: Host) => host,
    retrySessions: () => {},
    selectSession: () => {},
    selectForkSource: () => {},
    handleForkCreated: () => {},
    markIndexedSessionRead: () => {},
    openAgent: () => {},
    onSignedOut: () => {},
    ...overrides,
  };
}

test('ActivityShell renders WindowControls on all non-sessions domains in desktop shell and omits them in browser', () => {
  const restore = installMockDom();
  try {
    setLocale('zh-CN');
    configureDesktopBridge({
      ...createBrowserDesktopBridge(),
      hasNativeShell: true,
    });

    for (const domain of ['sessions', 'orchestrate', 'nodes', 'extensions', 'usage'] as const) {
      const markup = renderToStaticMarkup(
        createElement(ActivityShell, {
          activities: BUILT_IN_ACTIVITIES,
          activeActivity: domain,
          onSelectActivity: () => {},
          attentionCount: 0,
          inboxLabel: '审批收件箱',
          onOpenInbox: () => {},
          onOpenSettings: () => {},
          sessionsSurface: createElement('div', { 'data-testid': 'sessions' }),
          activeCanvas: createElement('div', { 'data-testid': domain }),
          canvasTitle: domain,
        }),
      );
      const matches = markup.match(/data-window-controls="true"/g) ?? [];
      assert.equal(matches.length, 1, `${domain} must render exactly 1 WindowControls group in GlobalTopBar`);
      assert.match(markup, /data-testid="global-top-bar"/);
      assert.match(markup, /data-testid="agent-speed-pill"/);
      assert.match(markup, /data-window-action="minimize"/);
      assert.match(markup, /data-window-action="maximize"/);
      assert.match(markup, /data-window-action="close"/);
    }

    const settingsMarkup = renderToStaticMarkup(
      createElement(SettingsDrawer, {
        user: TEST_USER,
        hosts: [TEST_HOST],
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
      }),
    );
    assert.equal(
      (settingsMarkup.match(/data-window-controls="true"/g) ?? []).length,
      1,
      'full-page Settings header must expose WindowControls under desktop shell',
    );

    configureDesktopBridge({
      ...createBrowserDesktopBridge(),
      hasNativeShell: false,
    });
    const browserMarkup = renderToStaticMarkup(
      createElement(ActivityShell, {
        activities: BUILT_IN_ACTIVITIES,
        activeActivity: 'nodes',
        onSelectActivity: () => {},
        attentionCount: 0,
        inboxLabel: 'Inbox',
        onOpenInbox: () => {},
        onOpenSettings: () => {},
        sessionsSurface: createElement('div'),
        activeCanvas: createElement('div'),
        canvasTitle: 'Nodes',
      }),
    );
    assert.doesNotMatch(browserMarkup, /data-window-controls="true"/);
  } finally {
    restore();
  }
});

test('Settings and HostDialog lazy-load cleanly, unmount when closed, and render synchronously after idle preload', async () => {
  const restore = installMockDom();
  try {
    setLocale('en-US');
    const dialogsSource = fs.readFileSync(
      path.join(repoRoot, 'web', 'src', 'views', 'console', 'ConsoleDialogs.tsx'),
      'utf8',
    );
    assert.doesNotMatch(
      dialogsSource,
      /^import\s+.*from\s+['"]\.\.\/SettingsDrawer['"]/m,
      'ConsoleDialogs must lazy-load SettingsDrawer rather than statically importing it',
    );
    assert.doesNotMatch(
      dialogsSource,
      /^import\s+.*from\s+['"]\.\.\/HostDialog['"]/m,
      'ConsoleDialogs must lazy-load HostDialog rather than statically importing it',
    );

    const closedHtml = renderToStaticMarkup(
      createElement(ConsoleDialogs, makeBaseDialogProps()),
    );
    assert.equal(closedHtml, '', 'closed ConsoleDialogs must mount zero dialog DOM');

    await preloadConsoleDialogs();

    const settingsHtml = renderToStaticMarkup(
      createElement(ConsoleDialogs, makeBaseDialogProps({ settingsOpen: true })),
    );
    assert.match(settingsHtml, /data-settings-layout="fullpage"/);
    assert.doesNotMatch(settingsHtml, /class="lazy-panel"/);
    assert.doesNotMatch(settingsHtml, /Loading Settings/);

    const hostHtml = renderToStaticMarkup(
      createElement(ConsoleDialogs, makeBaseDialogProps({ hostDialog: { host: null } })),
    );
    assert.match(hostHtml, /class="dialog dialog--host"/);
    assert.doesNotMatch(hostHtml, /class="lazy-panel"/);
    assert.doesNotMatch(hostHtml, /Loading Host settings/);

    // TerminalPanel unmounts xterm buffers when hidden, closed, or ancestor keepalive is hidden.
    assert.equal(
      shouldMountTerminalSurface({
        active: true,
        closing: false,
        documentHidden: false,
        ancestorHidden: false,
      }),
      true,
    );
    assert.equal(
      shouldMountTerminalSurface({
        active: false,
        closing: false,
        documentHidden: false,
        ancestorHidden: false,
      }),
      false,
    );
    assert.equal(
      shouldMountTerminalSurface({
        active: true,
        closing: false,
        documentHidden: true,
        ancestorHidden: false,
      }),
      false,
    );
    assert.equal(
      shouldMountTerminalSurface({
        active: true,
        closing: false,
        documentHidden: false,
        ancestorHidden: true,
      }),
      false,
    );
    assert.equal(
      renderToStaticMarkup(
        createElement(TerminalPanel, {
          hostId: 'h1',
          sessionId: 's1',
          cwd: '/tmp',
          hostKind: 'local',
          active: false,
          onClose: () => {},
        }),
      ),
      '',
      'inactive TerminalPanel must unmount DOM and xterm surface completely',
    );

    const hostHostHtml = renderToStaticMarkup(
      createElement(ConsoleDialogsHost, {
        dialogs: {
          hostDialog: null,
          setHostDialog: () => {},
          forkDialog: null,
          setForkDialog: () => {},
          newSessionOpen: false,
          setNewSessionOpen: () => {},
          newSessionProjectId: null,
          setNewSessionProjectId: () => {},
          newSessionHostId: null,
          setNewSessionHostId: () => {},
          newSessionCwd: null,
          setNewSessionCwd: () => {},
          inboxOpen: false,
          setInboxOpen: () => {},
          tasksOpen: false,
          setTasksOpen: () => {},
          delegationComposeOpen: false,
          setDelegationComposeOpen: () => {},
          delegationComposePreset: null,
          setDelegationComposePreset: () => {},
          openDelegationCompose: () => {},
          delegationReview: null,
          setDelegationReview: () => {},
          settingsOpen: true,
          setSettingsOpen: () => {},
          projectImportOpen: false,
          setProjectImportOpen: () => {},
          servicesOpen: false,
          setServicesOpen: () => {},
          modalOpen: true,
          openNewSession: () => {},
          openProjectImport: () => {},
        },
        selection: {
          provider: 'codex',
          setProvider: () => {},
          selectedHostId: TEST_HOST.id,
          setSelectedHostId: () => {},
          selectedSessionId: null,
          setSelectedSessionId: () => {},
          session: null,
          setSession: () => {},
          selectedAgyId: null,
          selectedClaude: false,
          selectedForkOrigin: null,
          selectSession: () => {},
          selectForkSource: () => {},
          handleForkCreated: () => {},
        },
        user: TEST_USER,
        hosts: [TEST_HOST],
        logicalProjects: [],
        workspaces: [],
        attention: null,
        setHosts: () => {},
        setLogicalProjects: () => {},
        setHostFilter: () => {},
        setDrawerOpen: () => {},
        setError: () => {},
        setSessionsByHost: () => {},
        setAttention: () => {},
        reloadClaudeCapability: () => {},
        refreshAfterProjectImport: () => {},
        setHostEnabled: async (host: Host) => host,
        retrySessions: () => {},
        markIndexedSessionRead: () => {},
        openAgent: () => {},
        onSignedOut: () => {},
      }),
    );
    assert.match(hostHostHtml, /data-settings-layout="fullpage"/);
    assert.doesNotMatch(hostHostHtml, /Loading Dialog/);

    clearLazyPanelCache('test:instant-panel');
    function SamplePanel({ text }: { text: string }) {
      return createElement('div', { 'data-testid': 'cached-sample' }, text);
    }
    await preloadLazyPanel('test:instant-panel', async () => ({ default: SamplePanel }));
    assert.equal(getCachedLazyPanel('test:instant-panel'), SamplePanel);
    const cachedHtml = renderToStaticMarkup(
      createElement(LazyPanel, {
        cacheKey: 'test:instant-panel',
        label: 'Sample',
        load: async () => ({ default: SamplePanel }),
        render: (Comp) => createElement(Comp, { text: 'zero-flash' }),
      }),
    );
    assert.match(cachedHtml, /zero-flash/);
    assert.doesNotMatch(cachedHtml, /Loading Sample/);
  } finally {
    clearLazyPanelCache('test:instant-panel');
    restore();
  }
});

test('opening HostDialog from Settings preserves Settings behind it and stacks dialog above settings', async () => {
  const restore = installMockDom();
  try {
    await preloadConsoleDialogs();
    const dialogsSource = fs.readFileSync(
      path.join(repoRoot, 'web', 'src', 'views', 'console', 'ConsoleDialogs.tsx'),
      'utf8',
    );
    const settingsBlock = dialogsSource.slice(
      dialogsSource.indexOf('<SettingsDrawer'),
      dialogsSource.indexOf('/>', dialogsSource.indexOf('<SettingsDrawer')),
    );
    assert.match(
      settingsBlock,
      /onAddHost=\{\(\) => setHostDialog\(\{ host: null \}\)\}/,
      'onAddHost must open HostDialog without closing Settings',
    );
    assert.match(
      settingsBlock,
      /onImportSshConfig=\{\(\) => setHostDialog\(\{ host: null, importOpen: true \}\)\}/,
      'onImportSshConfig must open HostDialog without closing Settings',
    );
    assert.match(
      settingsBlock,
      /onEditHost=\{\(host: Host\) => setHostDialog\(\{ host \}\)\}/,
      'onEditHost must open HostDialog without closing Settings',
    );

    const bothHtml = renderToStaticMarkup(
      createElement(
        ConsoleDialogs,
        makeBaseDialogProps({
          settingsOpen: true,
          hostDialog: { host: null },
        }),
      ),
    );
    const settingsIndex = bothHtml.indexOf('settings-page-layer');
    const dialogIndex = bothHtml.indexOf('dialog--host');
    assert.ok(settingsIndex >= 0 && dialogIndex > settingsIndex, 'HostDialog must mount after SettingsDrawer');

    const dialogCss = loadCss('components/08-dialogs.css');
    assert.match(dialogCss, /\.dialog-layer\s*\{[^}]*z-index:\s*100/);
  } finally {
    restore();
  }
});

test('ConnectionModeCards distinguishes Mode 1 vs Mode 4 clearly and SshImportPanel renders compact inline badges', () => {
  setLocale('zh-CN');
  const zhCards = renderToStaticMarkup(
    createElement(ConnectionModeCards, {
      kind: 'local',
      proxySocket: '',
      proxySelected: false,
      onSelectMode: () => {},
      t: tNow,
    }),
  );
  assert.match(zhCards, /data-connection-mode="local"[^>]*data-mode-tier="recommended"/);
  assert.match(zhCards, /日常本机首选/);
  assert.match(zhCards, /data-connection-mode="local-proxy"[^>]*data-mode-tier="advanced"/);
  assert.match(zhCards, /高级 · 仅复用外部自启进程/);

  setLocale('en-US');
  const enCards = renderToStaticMarkup(
    createElement(ConnectionModeCards, {
      kind: 'local',
      proxySocket: '',
      proxySelected: false,
      onSelectMode: () => {},
      t: tNow,
    }),
  );
  assert.match(enCards, /Recommended · Local default/);
  assert.match(enCards, /Advanced · External process only/);

  setLocale('zh-CN');
  const candidate: SshConfigCandidate = {
    alias: 'batch-gpu',
    aliases: ['batch-gpu'],
    target: 'batchcom@10.0.0.8:30157',
    hostName: '10.0.0.8',
    user: 'batchcom',
    port: 30157,
    identityFile: '~/.ssh/id_ed25519',
  };
  const sshHtml = renderToStaticMarkup(
    createElement(SshImportPanel, {
      sshConfig: { source: '~/.ssh/config', candidates: [candidate], skipped: [] },
      sshConfigBusy: false,
      sshConfigError: '',
      sshImportable: [candidate],
      sshSelectedAliases: ['batch-gpu'],
      sshSelectedCount: 1,
      onReload: () => {},
      onClose: () => {},
      onToggleAlias: () => {},
      onSelectAllVisible: () => {},
      onDeselectAllVisible: () => {},
      onInvertVisible: () => {},
      onImportSelected: () => {},
      t: tNow,
    }),
  );
  assert.match(sshHtml, /ssh-import-primary/);
  assert.match(sshHtml, /ssh-import-meta/);
  assert.match(sshHtml, /class="chip ssh-import-tag">用户 batchcom</);
  assert.match(sshHtml, /class="chip ssh-import-tag">端口 30157</);
  assert.match(sshHtml, /ssh-import-key/);
  setLocale('en-US');
});

test('homepage stylesheets eliminate hardcoded px font sizes and scale cleanly across 12px/14px/18px/22px', async (context) => {
  const auditedSheets = [
    'components/04-rail.css',
    'components/05-transcript.css',
    'components/06-composer.css',
    'components/08-dialogs.css',
    'components/18-rail-host.css',
    'components/25-tabs.css',
    'components/26-workbench.css',
    'components/29-visual-polish.css',
    'components/12d-settings-memory-hosts.css',
  ];
  for (const sheet of auditedSheets) {
    const css = loadCss(sheet);
    assert.doesNotMatch(
      css,
      /font-size:\s*\d+(?:\.\d+)?px\b/,
      `${sheet} must use --fs-* tokens instead of hardcoded px font-size`,
    );
    assert.doesNotMatch(
      css,
      /#[0-9a-f]{3,8}\b|rgba?\(/i,
      `${sheet} must not contain raw color literals`,
    );
  }

  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for font-scale layout check');
    return;
  }

  try {
    const styles = loadCss('theme.css', 'components.css', 'components/32-paseo-nav.css');
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <style>${styles}</style>
      <div class="console">
        <aside class="rail">
          <div class="rail-top"><div class="rail-title"><span>Workspaces</span></div></div>
          <div class="rail-list">
            <div class="paseo-workspace">
              <button class="paseo-workspace__main"><span class="paseo-workspace__name">Alpha repo</span></button>
            </div>
          </div>
        </aside>
        <main class="workbench">
          <div class="workspace-tabs">
            <div class="workspace-tabs__scroll">
              <div class="workspace-tab is-active">
                <button class="workspace-tab__main"><span class="workspace-tab__title">Main session</span></button>
              </div>
            </div>
          </div>
          <div class="transcript-body">
            <div class="item-row item-row--agent"><div class="message-text">Hello scaled world</div></div>
          </div>
          <div class="composer-zone">
            <div class="composer">
              <textarea class="composer-input">Draft prompt</textarea>
            </div>
          </div>
        </main>
      </div>
    `);

    const measured: Record<number, { rail: number; tab: number; msg: number; input: number }> = {};
    for (const sizePx of [12, 14, 18, 22, 26]) {
      const result = await page.evaluate((px) => {
        const scale = Number((px / 18).toFixed(3));
        const root = document.documentElement.style;
        root.setProperty('--ui-scale', String(scale));
        root.setProperty('--fs-xs', `${Math.max(9, Math.round(12.5 * scale * 10) / 10)}px`);
        root.setProperty('--fs-sm', `${Math.max(9.5, Math.round(14.5 * scale * 10) / 10)}px`);
        root.setProperty('--fs-body', `${px}px`);
        root.setProperty('--fs-md', `${px}px`);
        root.setProperty('--fs-lg', `${Math.round(21 * scale * 10) / 10}px`);
        root.setProperty('--fs-xl', `${Math.round(26 * scale * 10) / 10}px`);
        root.setProperty('--fs-input', `${px}px`);
        root.setProperty('--rail-row-title', `${Math.max(10, Math.round(15 * scale * 10) / 10)}px`);

        const railEl = document.querySelector('.paseo-workspace__main')!;
        const tabEl = document.querySelector('.workspace-tab__main')!;
        const msgEl = document.querySelector('.item-row--agent')!;
        const inputEl = document.querySelector('.composer-input')!;
        return {
          rail: parseFloat(getComputedStyle(railEl).fontSize),
          tab: parseFloat(getComputedStyle(tabEl).fontSize),
          msg: parseFloat(getComputedStyle(msgEl).fontSize),
          input: parseFloat(getComputedStyle(inputEl).fontSize),
          overflow: document.documentElement.scrollWidth > window.innerWidth,
        };
      }, sizePx);

      assert.equal(result.overflow, false, `no horizontal overflow at ${sizePx}px`);
      measured[sizePx] = result;
    }

    assert.ok(measured[12].rail < measured[14].rail && measured[14].rail < measured[18].rail && measured[18].rail < measured[22].rail && measured[22].rail < measured[26].rail);
    assert.ok(measured[12].tab < measured[14].tab && measured[14].tab < measured[18].tab && measured[18].tab < measured[22].tab && measured[22].tab < measured[26].tab);
    assert.ok(measured[12].msg < measured[14].msg && measured[14].msg < measured[18].msg && measured[18].msg < measured[22].msg && measured[22].msg < measured[26].msg);
    assert.ok(measured[12].input < measured[14].input && measured[14].input < measured[18].input && measured[18].input < measured[22].input && measured[22].input < measured[26].input);
  } finally {
    await browser.close();
  }
});
