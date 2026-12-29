import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { Host, LogicalProject } from '../src/lib/api';
import { setLocale } from '../src/i18n/store';
import {
  QuickWindowProjectPickerPopover,
  buildQuickWindowPickerGroups,
  folderBasename,
  formatQuickWindowTargetLabel,
  isQuickWindowPickerItemActive,
  normalizePickerPath,
} from '../src/views/quickWindow/QuickWindowProjectPicker';
import { QuickWindowComposerBar } from '../src/views/quickWindow/QuickWindowComposerBar';
import { zhCN } from '../src/i18n/locales/zh-CN';
import { enUS } from '../src/i18n/locales/en-US';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

const WIN_HOST: Host = {
  id: 'h-win',
  name: 'win',
  kind: 'local',
  baseUrl: null,
  sshTarget: null,
  status: 'online',
  enabled: true,
};

const ZGCA_HOST: Host = {
  id: 'h-zgca',
  name: 'zgca',
  kind: 'ssh',
  baseUrl: null,
  sshTarget: 'alice@zgca.example',
  status: 'online',
  enabled: true,
};

const DISABLED_HOST: Host = {
  id: 'h-disabled',
  name: 'old-box',
  kind: 'ssh',
  baseUrl: null,
  sshTarget: 'old@example',
  status: 'offline',
  enabled: false,
};

test('Task 1: Rust prewarm_quick_window builds hidden non-focused skip-taskbar window without show/focus', () => {
  const qwRs = readRepo('src-tauri/src/quick_window.rs');
  assert.match(
    qwRs,
    /pub fn prewarm_quick_window<R: Runtime>\(\s*app: &AppHandle<R>,\s*gateway: &GatewayManager,\s*quick: &QuickWindowManager,\s*\)/,
  );
  assert.match(qwRs, /quick\.config\(\)/);
  assert.match(qwRs, /\.visible\(false\)/);
  assert.match(qwRs, /\.focused\(false\)/);
  assert.match(qwRs, /\.skip_taskbar\(true\)/);

  const prewarmFn = qwRs.slice(
    qwRs.indexOf('pub fn prewarm_quick_window'),
    qwRs.indexOf('pub fn toggle_quick_window'),
  );
  assert.doesNotMatch(prewarmFn, /\.show\(/);
  assert.doesNotMatch(prewarmFn, /\.set_focus\(/);

  const gatewayRs = readRepo('src-tauri/src/gateway.rs');
  assert.match(gatewayRs, /schedule_quick_window_prewarm/);
  assert.match(gatewayRs, /Duration::from_millis\(800\)/);
  assert.match(gatewayRs, /run_on_main_thread/);
  assert.match(gatewayRs, /crate::quick_window::prewarm_quick_window/);
  assert.ok(gatewayRs.split(/\r?\n/).length <= 800, 'gateway.rs must stay <= 800 lines');
});

test('Task 2: ?quick=1 uses lightweight CSS bundle, non-blocking mount, and eager QuickComposeView import', () => {
  const qwCss = readRepo('web/src/styles/quick-window.css');
  const imports = [...qwCss.matchAll(/@import\s+['"]([^'"]+)['"];/g)].map((m) => m[1]);
  assert.ok(imports.length >= 8);
  for (const rel of imports) {
    const resolved = path.resolve(REPO_ROOT, 'web/src/styles', rel);
    assert.ok(fs.existsSync(resolved), `missing CSS import target: ${rel}`);
  }
  assert.doesNotMatch(qwCss, /#[0-9a-fA-F]{3,8}\b/, 'quick-window.css must avoid hex colors');
  assert.doesNotMatch(qwCss, /\b(?:rgb|hsl)a?\s*\(/i, 'quick-window.css must avoid rgb/hsl');
  assert.doesNotMatch(qwCss, /backdrop-filter/i, 'quick-window.css must avoid backdrop-filter');
  assert.doesNotMatch(qwCss, /\/\*\*?[^*]*#\d+/, 'quick-window.css must avoid #123 comments');

  const mainTsx = readRepo('web/src/main.tsx');
  assert.match(mainTsx, /new URLSearchParams\(window\.location\.search\)\.get\('quick'\) === '1'/);
  assert.match(mainTsx, /import\('\.\/styles\/quick-window\.css'\)/);
  assert.match(mainTsx, /import\('\.\/styles\/components(?:-core)?\.css'\)/);
  assert.match(mainTsx, /if \(isQuickWindow\)[\s\S]*?void configureDesktopRuntime\(/);
  assert.match(mainTsx, /renderApp\(container\);/);

  const appTsx = readRepo('web/src/App.tsx');
  assert.match(
    appTsx,
    /const quickComposeModule = quickComposeRoute \? import\('\.\/views\/QuickComposeView'\) : null;/,
  );
  assert.match(appTsx, /const \[checking, setChecking\] = useState\(!quickComposeRoute\);/);
  assert.match(appTsx, /if \(quickComposeRoute && !quickUnauthorized\)/);
  assert.match(appTsx, /onUserHydrated=/);
  assert.match(appTsx, /onUnauthorized=/);

  const qwView = readRepo('web/src/views/QuickComposeView.tsx');
  assert.match(qwView, /window\.addEventListener\('focus', focusComposer\)/);
  assert.doesNotMatch(qwView, /initialFocusDone/);
});

test('Task 3: QuickWindowProjectPicker groups all workspaces, standalone, and recent dirs under host headers', () => {
  setLocale('en-US');
  const projects: LogicalProject[] = [
    {
      id: 'proj-dual',
      name: 'Nav Platform',
      workspaces: [
        {
          id: 'ws-win-1',
          projectId: 'proj-dual',
          hostId: 'h-win',
          cwd: 'C:\\Projects\\nav-ui',
          branch: 'main',
          kind: 'checkout',
          parentWorkspaceId: null,
        },
        {
          id: 'ws-zgca-1',
          projectId: 'proj-dual',
          hostId: 'h-zgca',
          cwd: '/home/alice/interactive-nav-platform',
          branch: 'dev',
          kind: 'checkout',
          parentWorkspaceId: null,
        },
        {
          id: 'ws-disabled',
          projectId: 'proj-dual',
          hostId: 'h-disabled',
          cwd: '/srv/disabled-repo',
          branch: null,
          kind: 'checkout',
          parentWorkspaceId: null,
        },
      ],
    },
  ];

  const { groups, totalItems } = buildQuickWindowPickerGroups({
    hosts: [WIN_HOST, ZGCA_HOST, DISABLED_HOST],
    logicalProjects: projects,
    workspaces: [
      {
        id: 'ws-standalone-win',
        projectId: null,
        hostId: 'h-win',
        cwd: 'C:\\Projects\\scratch-tools',
        kind: 'checkout',
      },
      {
        id: 'ws-archived',
        projectId: null,
        hostId: 'h-win',
        cwd: 'C:\\Projects\\archived-repo',
        kind: 'checkout',
        archived: true,
      },
      {
        id: 'ws-zgca-1',
        projectId: 'proj-dual',
        hostId: 'h-zgca',
        cwd: '/home/alice/interactive-nav-platform',
        kind: 'checkout',
      },
    ],
    recentDirectories: [
      { hostId: 'h-zgca', cwd: '/home/alice/interactive-nav-platform/' },
      { hostId: 'h-zgca', cwd: '/home/alice/nav_agent' },
      { hostId: 'h-win', cwd: 'C:\\Projects\\extra-a' },
      { hostId: 'h-win', cwd: 'C:\\Projects\\extra-b' },
      { hostId: 'h-disabled', cwd: '/srv/ignored-recent' },
    ],
  });

  // 3 win (nav-ui, scratch-tools, extra-a, extra-b -> 4) + 2 zgca (interactive-nav-platform, nav_agent) = 6
  assert.equal(totalItems, 6);
  assert.deepEqual(
    groups.map((g) => g.hostId),
    ['h-win', 'h-zgca'],
  );
  assert.ok(groups[0]?.items.some((i) => i.workspaceId === 'ws-win-1'));
  assert.ok(groups[0]?.items.some((i) => i.workspaceId === 'ws-standalone-win'));
  assert.ok(groups[1]?.items.some((i) => i.workspaceId === 'ws-zgca-1'));
  assert.ok(groups[1]?.items.some((i) => i.cwd === '/home/alice/nav_agent' && i.source === 'recent'));

  assert.equal(folderBasename('C:\\Projects\\AI\\ai-agent-workspace\\'), 'ai-agent-workspace');
  assert.equal(folderBasename('/home/alice/interactive-nav-platform/'), 'interactive-nav-platform');
  assert.equal(normalizePickerPath('C:\\Projects\\Demo\\'), 'c:/projects/demo');

  assert.equal(
    isQuickWindowPickerItemActive(
      'project',
      { hostId: 'h-zgca', logicalProjectId: null, workspaceId: null, cwd: '/home/alice/nav_agent/' },
      { hostId: 'h-zgca', workspaceId: null, cwd: '/home/alice/nav_agent' },
    ),
    true,
  );
  assert.equal(
    isQuickWindowPickerItemActive(
      'project',
      { hostId: 'h-win', logicalProjectId: null, workspaceId: null, cwd: '/home/alice/nav_agent' },
      { hostId: 'h-zgca', workspaceId: null, cwd: '/home/alice/nav_agent' },
    ),
    false,
  );
  assert.equal(
    isQuickWindowPickerItemActive(
      'project',
      { hostId: 'h-zgca', logicalProjectId: 'proj-dual', workspaceId: 'ws-zgca-1', cwd: '/home/alice/interactive-nav-platform' },
      { hostId: 'h-win', workspaceId: 'ws-win-1', cwd: 'C:\\Projects\\nav-ui' },
    ),
    false,
  );

  // Search filter renders when totalItems > 5
  const popoverHtml = renderToStaticMarkup(
    React.createElement(QuickWindowProjectPickerPopover, {
      open: true,
      mode: 'project',
      selectedHostId: 'h-zgca',
      selectedProject: {
        hostId: 'h-zgca',
        logicalProjectId: null,
        workspaceId: null,
        cwd: '/home/alice/nav_agent/',
      },
      hosts: [WIN_HOST, ZGCA_HOST],
      logicalProjects: projects,
      workspaces: [
        {
          id: 'ws-standalone-win',
          projectId: null,
          hostId: 'h-win',
          cwd: 'C:\\Projects\\scratch-tools',
          kind: 'checkout',
        },
      ],
      recentDirectories: [
        { hostId: 'h-zgca', cwd: '/home/alice/nav_agent' },
        { hostId: 'h-win', cwd: 'C:\\Projects\\extra-a' },
        { hostId: 'h-win', cwd: 'C:\\Projects\\extra-b' },
      ],
      onClose: () => undefined,
      onSelectTemporary: () => undefined,
      onSelectProject: () => undefined,
    }),
  );
  assert.match(popoverHtml, /data-qw-picker-search="true"/);
  assert.match(popoverHtml, /data-qw-picker-host="h-win"/);
  assert.match(popoverHtml, /data-qw-picker-host="h-zgca"/);
  assert.match(popoverHtml, /interactive-nav-platform/);
  assert.match(popoverHtml, /nav_agent/);
  assert.match(popoverHtml, /quick-window__picker-item--active[^>]*data-qw-pick-host="h-zgca"[^>]*data-qw-pick-cwd="\/home\/alice\/nav_agent"/);

  // Search filter omitted when totalItems <= 5
  const smallHtml = renderToStaticMarkup(
    React.createElement(QuickWindowProjectPickerPopover, {
      open: true,
      mode: 'temporary',
      selectedHostId: 'h-win',
      selectedProject: null,
      hosts: [WIN_HOST],
      logicalProjects: [],
      recentDirectories: [{ hostId: 'h-win', cwd: 'C:\\Projects\\one' }],
      onClose: () => undefined,
      onSelectTemporary: () => undefined,
      onSelectProject: () => undefined,
    }),
  );
  assert.doesNotMatch(smallHtml, /data-qw-picker-search="true"/);
});

test('Task 2 & 3: QuickWindowComposerBar keeps textarea enabled during boot and formats concise target pill', () => {
  setLocale('en-US');
  assert.equal(
    formatQuickWindowTargetLabel({
      mode: 'project',
      temporaryLabel: 'Ephemeral',
      projectFallbackLabel: 'Project',
      selectedProject: {
        hostId: 'h-zgca',
        logicalProjectId: null,
        workspaceId: 'ws-1',
        cwd: '/home/alice/interactive-nav-platform',
      },
      hosts: [WIN_HOST, ZGCA_HOST],
      targetHostId: 'h-zgca',
      logicalProjects: [],
    }),
    'interactive-nav-platform · zgca',
  );
  assert.equal(
    formatQuickWindowTargetLabel({
      mode: 'project',
      temporaryLabel: 'Ephemeral',
      projectFallbackLabel: 'Project',
      selectedProject: {
        hostId: 'h-win',
        logicalProjectId: null,
        workspaceId: 'ws-1',
        cwd: 'C:\\Projects\\ai-agent-workspace',
      },
      hosts: [WIN_HOST],
      targetHostId: 'h-win',
      logicalProjects: [],
    }),
    'ai-agent-workspace',
  );

  const html = renderToStaticMarkup(
    React.createElement(QuickWindowComposerBar, {
      userId: '',
      mode: 'project',
      targetHostId: '',
      selectedProject: {
        hostId: 'h-zgca',
        logicalProjectId: null,
        workspaceId: 'ws-zgca',
        cwd: '/home/alice/interactive-nav-platform',
      },
      selectedProvider: 'auto',
      effectiveProvider: undefined,
      selectedProfileId: '',
      selectedModel: '',
      selectedEffort: '',
      models: [],
      profiles: [],
      hosts: [WIN_HOST, ZGCA_HOST],
      logicalProjects: [],
      workspaces: [],
      recentDirectories: [],
      bootstrapLoading: true,
      activeTemplates: [],
      hasSelectedSession: false,
      expanded: false,
      historyOpen: false,
      openPopover: 'none',
      message: 'hello',
      attachments: [],
      capturing: false,
      capability: null,
      capabilitySettledHost: '',
      capabilityLoading: true,
      canSend: false,
      sending: false,
      warning: '',
      error: '',
      voice: {
        enabled: false,
        state: { phase: 'idle', error: null, interim: '' },
        start: () => undefined,
        stop: () => undefined,
        abort: () => undefined,
        dismissError: () => undefined,
      },
      messageRef: React.createRef<HTMLTextAreaElement>(),
      onOpenPopoverChange: () => undefined,
      onSelectTemporary: () => undefined,
      onSelectProject: () => undefined,
      onSelectProvider: () => undefined,
      onSelectProfileId: () => undefined,
      onSelectModel: () => undefined,
      onResetModel: () => undefined,
      onChangeEffort: () => undefined,
      onResetEffort: () => undefined,
      onMessageChange: () => undefined,
      onMessageKeyDown: () => undefined,
      onCaptureScreen: () => undefined,
      onRemoveAttachment: () => undefined,
      onSend: () => undefined,
    }),
  );

  // Textarea is NOT disabled during bootstrap/capability settling
  const textareaTag = html.match(/<textarea[^>]*>/)?.[0] ?? '';
  assert.ok(textareaTag, 'textarea must render');
  assert.equal(/\bdisabled\b/.test(textareaTag), false, 'textarea must not be disabled during boot');
  // Send button IS disabled until target settles
  const sendBtnTag = html.match(/<button[^>]*quick-compose__send-btn[^>]*>/)?.[0] ?? '';
  assert.ok(sendBtnTag, 'send button must render');
  assert.match(sendBtnTag, /\bdisabled=""|\bdisabled\b/);
  // Trigger pill displays basename · hostName, not full raw cwd
  assert.match(html, /interactive-nav-platform · zgca/);
  assert.doesNotMatch(html, /<span class="quick-window__project-chip-label">\/home\/alice\/interactive-nav-platform/);
  // Mirrored i18n keys exist
  assert.ok(zhCN['quickWindow.picker.searchPlaceholder']);
  assert.ok(enUS['quickWindow.picker.searchPlaceholder']);
  assert.ok(zhCN['quickWindow.picker.noMatches']);
  assert.ok(enUS['quickWindow.picker.noMatches']);
  assert.ok(zhCN['quickWindow.picker.recentBadge']);
  assert.ok(enUS['quickWindow.picker.recentBadge']);
});

test('Task 2 & 3 server: /bootstrap returns user, all non-archived enabled workspaces, recentDirectories, and POST /sessions handles logicalProjectId: null', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-qw-server-test-'));
  const prevData = process.env.CODEX_HUB_DATA;
  process.env.CODEX_HUB_DATA = tmpRoot;

  const dbMod = await import('../../server/src/db.js');
  const twMod = await import('../../server/src/db/taskWorkspaces.js');
  const lcMod = await import('../../server/src/db/workspaceLifecycle.js');
  const authMod = await import('../../server/src/auth.js');
  const qwMod = await import('../../server/src/quickWindow.js');
  const { createQuickWindowRouter } = await import('../../server/src/routes/quickWindow.js');

  const userId = 'u-r3-qw';
  dbMod.createUser({
    id: userId,
    username: 'r3_qw_user',
    passwordHash: authMod.hashPassword('pw-123456'),
    role: 'admin',
  });
  dbMod.insertHost(userId, 'h-win', {
    name: 'win',
    kind: 'local',
    enabled: true,
    providers: ['codex'],
  });
  dbMod.insertHost(userId, 'h-zgca', {
    name: 'zgca',
    kind: 'ssh',
    sshTarget: 'alice@zgca.example',
    enabled: true,
    providers: ['codex'],
  });
  dbMod.insertHost(userId, 'h-off', {
    name: 'off',
    kind: 'ssh',
    sshTarget: 'off@example',
    enabled: false,
    providers: ['codex'],
  });

  const standaloneDir = path.join(tmpRoot, 'standalone-win');
  const defaultDir = path.join(tmpRoot, 'default-win');
  fs.mkdirSync(standaloneDir, { recursive: true });
  fs.mkdirSync(defaultDir, { recursive: true });
  const realStandalone = fs.realpathSync(standaloneDir);
  const realDefault = fs.realpathSync(defaultDir);

  dbMod.insertWorkspace({
    id: 'ws-default',
    userId,
    projectId: null,
    hostId: 'h-win',
    cwd: realDefault,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  });
  dbMod.insertWorkspace({
    id: 'ws-standalone',
    userId,
    projectId: null,
    hostId: 'h-win',
    cwd: realStandalone,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  });
  dbMod.insertWorkspace({
    id: 'ws-zgca',
    userId,
    projectId: null,
    hostId: 'h-zgca',
    cwd: '/home/alice/interactive-nav-platform',
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  });
  dbMod.insertWorkspace({
    id: 'ws-archived',
    userId,
    projectId: null,
    hostId: 'h-win',
    cwd: path.join(tmpRoot, 'archived-dir'),
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  });
  lcMod.setWorkspaceLifecycle(userId, 'ws-archived', { archived: true });
  dbMod.insertWorkspace({
    id: 'ws-off',
    userId,
    projectId: null,
    hostId: 'h-off',
    cwd: '/srv/disabled-ws',
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
  });

  dbMod.savePathMapping({
    userId,
    workspaceId: 'ws-standalone',
    hostId: 'h-win',
    localRoot: realStandalone,
    hostRoot: realStandalone,
    state: 'verified',
    platform: process.platform === 'win32' ? 'win32' : 'posix',
    caseSensitivity: process.platform === 'win32' ? 'insensitive' : 'sensitive',
    homePath: os.homedir(),
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  qwMod.setUserQuickWindowSettings(userId, {
    defaultMode: 'project',
    defaultProject: {
      hostId: 'h-win',
      logicalProjectId: null,
      workspaceId: 'ws-default',
      cwd: realDefault,
    },
  });

  twMod.createTaskWorkspace({
    userId,
    hostId: 'h-zgca',
    projectCwd: '/home/alice/interactive-nav-platform',
    title: 'Already managed',
  });
  twMod.createTaskWorkspace({
    userId,
    hostId: 'h-zgca',
    projectCwd: '/home/alice/nav_agent',
    title: 'Recent remote folder',
  });
  twMod.createTaskWorkspace({
    userId,
    hostId: 'h-off',
    projectCwd: '/srv/off-recent',
    title: 'Disabled host folder',
  });

  const started: Array<{ hostId: string; cwd: string }> = [];
  const router = createQuickWindowRouter({
    startProviderSession: async ({ host, cwd }) => {
      started.push({ hostId: host.id, cwd });
      return { sessionId: 's-1', session: { id: 's-1', cwd, updatedAt: Date.now() } };
    },
  });

  const app = express();
  app.use((req, _res, next) => {
    const out: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    (req as express.Request & { cookies: Record<string, string> }).cookies = out;
    next();
  });
  app.use(express.json());
  app.use('/api/quick-window', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/quick-window`;
  const cookie = `ch_session=${authMod.createSessionToken(userId)}`;

  try {
    const bootRes = await fetch(`${baseUrl}/bootstrap`, { headers: { cookie } });
    assert.equal(bootRes.status, 200);
    const boot = (await bootRes.json()) as {
      user: { id: string; username: string; role: string };
      workspaces: Array<{ id: string; hostId: string; projectId: string | null }>;
      recentDirectories: Array<{ hostId: string; cwd: string }>;
    };
    assert.deepEqual(boot.user, { id: userId, username: 'r3_qw_user', role: 'admin' });
    const wsIds = boot.workspaces.map((w) => w.id);
    assert.ok(wsIds.includes('ws-standalone'));
    assert.ok(wsIds.includes('ws-zgca'));
    assert.equal(wsIds.includes('ws-archived'), false);
    assert.equal(wsIds.includes('ws-off'), false);
    assert.deepEqual(boot.recentDirectories, [
      { hostId: 'h-zgca', cwd: '/home/alice/nav_agent' },
    ]);

    // Standalone workspace with logicalProjectId: null succeeds cleanly
    const standaloneRes = await fetch(`${baseUrl}/sessions`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'project',
        hostId: 'h-win',
        workspaceId: 'ws-standalone',
        cwd: realStandalone,
        logicalProjectId: null,
        provider: 'codex',
      }),
    });
    assert.equal(standaloneRes.status, 201);
    const standaloneBody = (await standaloneRes.json()) as {
      workspaceId: string | null;
      projectId: string | null;
      session: { logicalProjectId: string | null };
    };
    assert.equal(standaloneBody.workspaceId, 'ws-standalone');
    assert.equal(standaloneBody.projectId, null);
    assert.equal(standaloneBody.session.logicalProjectId, null);
    assert.equal(started.length, 1);

    // Explicit workspaceId: null does NOT silently fall back to prefs.defaultProject.workspaceId
    const explicitNullRes = await fetch(`${baseUrl}/sessions`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'project',
        hostId: 'h-zgca',
        workspaceId: null,
        cwd: '/home/alice/nav_agent',
        logicalProjectId: null,
        provider: 'codex',
      }),
    });
    assert.equal(explicitNullRes.status, 409);
    assert.equal(started.length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevData === undefined) delete process.env.CODEX_HUB_DATA;
    else process.env.CODEX_HUB_DATA = prevData;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* ignore cleanup timing */
    }
  }
});
