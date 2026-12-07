import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';
import { loadCss } from './cssStyles';
import '../src/i18n/settingsCatalogs';
import '../src/i18n/dialogCatalogs';
import type { Host, HostProviderAuthMatrix, HostTelemetry } from '../src/lib/api';
import {
  SOVREL_LAUNCH_ASSIST_SESSION_EVENT,
  buildHostCliAssistPrompt,
  buildHostConnectionAssistPrompt,
  detectHostAssistIssue,
  dispatchLaunchAssistSession,
  type LaunchAssistSessionDetail,
} from '../src/lib/agentAssistPrompts';
import type { SettingsPanelActions, SettingsPanelSnapshot } from '../src/views/settings/types';

Object.assign(globalThis, { React });

const { HostsPanel } = await import('../src/views/settings/HostsPanel');
const { NodesRemoteView } = await import('../src/views/nodes/NodesRemoteView');
const { HostDialog } = await import('../src/views/HostDialog');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('agentAssistPrompts builds exact diagnostic prompts, detects issues accurately, and dispatches custom event', () => {
  const connPrompt = buildHostConnectionAssistPrompt({
    name: 'tencent',
    target: 'ubuntu@49.233.81.107',
    error: 'Connection timed out',
  });
  assert.equal(
    connPrompt,
    '请使用本机终端或工具，帮我测试 SSH 连接到 ubuntu@49.233.81.107（主机：tencent），排查当前无法连接的原因（错误：Connection timed out），检查网络连通性、SSH 端口、~/.ssh/config 别名、私钥权限及认证方式，并给出具体修复方案。',
  );

  const cliPrompt = buildHostCliAssistPrompt({
    name: 'tencent',
    target: 'ubuntu@49.233.81.107',
    missingProviders: ['Codex'],
  });
  assert.match(
    cliPrompt,
    /^请通过 SSH 连接到 ubuntu@49\.233\.81\.107（主机：tencent），排查 Codex \/ AGY \/ Claude CLI 的安装路径、非交互式 SSH PATH（如 ~\/\.local\/bin、nvm、npm-global）及登录状态，给出定位结论、配置修复或安装命令建议。/,
  );
  assert.match(cliPrompt, /Codex/);

  // Healthy host with unconfigured optional AGY/Claude produces no false alarm.
  const healthyIssue = detectHostAssistIssue({
    host: { name: 'tencent', kind: 'ssh', sshTarget: 'ubuntu@49.233.81.107', enabled: true },
    hostStatus: 'online',
    cliGroup: {
      hostId: 'h-tencent',
      name: 'tencent',
      kind: 'ssh',
      providers: [
        {
          provider: 'codex',
          availability: 'available',
          version: '0.172.0',
          loginStatus: 'authenticated',
          cachedAt: 1,
          expiresAt: 9999999999999,
          stale: false,
          errorKind: null,
        },
        {
          provider: 'agy',
          availability: 'unsupported',
          version: null,
          loginStatus: null,
          cachedAt: 1,
          expiresAt: 9999999999999,
          stale: false,
          errorKind: 'not-configured',
        },
      ],
    },
  });
  assert.equal(healthyIssue, null);

  // Degraded SSH host with missing Codex triggers host-cli assist.
  const cliIssue = detectHostAssistIssue({
    host: { name: 'tencent', kind: 'ssh', sshTarget: 'ubuntu@49.233.81.107', enabled: true },
    hostStatus: 'degraded',
  });
  assert.equal(cliIssue?.kind, 'host-cli');

  // Offline SSH host triggers host-connection assist.
  const connIssue = detectHostAssistIssue({
    host: { name: 'tencent', kind: 'ssh', sshTarget: 'ubuntu@49.233.81.107', enabled: true, error: 'host unreachable' },
    hostStatus: 'offline',
  });
  assert.equal(connIssue?.kind, 'host-connection');

  // Custom event dispatch passes payload cleanly.
  const listeners = new Map<string, Array<(event: Event) => void>>();
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevCustomEvent = (globalThis as Record<string, unknown>).CustomEvent;
  class MockCustomEvent<T> {
    type: string;
    detail: T;
    constructor(type: string, init?: { detail: T }) {
      this.type = type;
      this.detail = init!.detail;
    }
  }
  (globalThis as Record<string, unknown>).CustomEvent = MockCustomEvent;
  (globalThis as Record<string, unknown>).window = {
    dispatchEvent(ev: { type: string }) {
      for (const fn of listeners.get(ev.type) ?? []) fn(ev as unknown as Event);
      return true;
    },
  };
  const received: LaunchAssistSessionDetail[] = [];
  listeners.set(SOVREL_LAUNCH_ASSIST_SESSION_EVENT, [
    (ev) => received.push((ev as unknown as { detail: LaunchAssistSessionDetail }).detail),
  ]);
  try {
    const ok = dispatchLaunchAssistSession({
      prompt: connPrompt,
      hostName: 'tencent',
      kind: 'host-connection',
    });
    assert.equal(ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0]?.hostName, 'tencent');
    assert.equal(received[0]?.kind, 'host-connection');
    assert.equal(received[0]?.prompt, connPrompt);
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).CustomEvent = prevCustomEvent;
  }
});

test('NodesRemoteView shows CPU model, full GPU model with wrap/title, honest No discrete GPU, and AI assist button', () => {
  setLocale('zh-CN');
  const now = Date.now();
  const hosts: Host[] = [
    {
      id: 'h-win',
      name: 'win',
      kind: 'local',
      enabled: true,
      status: 'online',
      lastSeenAt: now,
      error: null,
      serverVersion: '0.1.62',
    },
    {
      id: 'h-tencent',
      name: 'tencent',
      kind: 'ssh',
      sshTarget: 'ubuntu@49.233.81.107',
      enabled: true,
      status: 'offline',
      hostReachable: false,
      errorKind: 'unreachable',
      lastSeenAt: null,
      error: 'host could not be reached',
      serverVersion: null,
    },
  ];
  const telemetry: Record<string, HostTelemetry | null> = {
    'h-win': {
      status: 'fresh',
      sampledAt: now,
      expiresAt: now + 15_000,
      cpuPercent: 24,
      load1: null,
      cpuCount: 16,
      cpuModel: 'Intel(R) Core(TM) Ultra 9 285H',
      memory: { usedBytes: 28 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, percent: 89 },
      disk: { mount: 'C:\\', usedBytes: 860 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3, percent: 86 },
      gpu: {
        name: 'Intel(R) Arc(TM) 140T GPU (16GB)',
        percent: 12,
        memoryUsedBytes: null,
        memoryTotalBytes: 4293918720,
        source: 'windows-wmi',
      },
      error: null,
    },
    'h-tencent': {
      status: 'fresh',
      sampledAt: now,
      expiresAt: now + 15_000,
      cpuPercent: 8,
      load1: 0.34,
      cpuCount: 4,
      cpuModel: 'Intel(R) Xeon(R) Gold 6148 CPU @ 2.40GHz',
      memory: { usedBytes: 1.7 * 1024 ** 3, totalBytes: 3.5 * 1024 ** 3, percent: 48 },
      disk: { mount: '/', usedBytes: 43 * 1024 ** 3, totalBytes: 63 * 1024 ** 3, percent: 69 },
      gpu: {
        status: 'none',
        name: null,
        percent: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        source: 'unavailable',
      },
      error: null,
    },
  };
  const html = renderToStaticMarkup(
    createElement(NodesRemoteView, {
      user: { id: 'u1', username: 'admin', role: 'admin' },
      hosts,
      services: [],
      initialTelemetry: telemetry,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onSetHostEnabled: async (h) => h,
      onOpenServiceTab: () => {},
      onOpenServices: () => {},
      onOpenSettings: () => {},
    }),
  );

  // CPU model, full GPU model with wrap & title tooltip, and honest "无独立 GPU" replace "未采集".
  assert.match(html, /16 核 · Intel\(R\) Core\(TM\) Ultra 9 285H/);
  assert.match(html, /nodes-metric__detail nodes-metric__detail--wrap" title="Intel\(R\) Arc\(TM\) 140T GPU \(16GB\) · 4\.00 GB"/);
  assert.match(html, /Intel\(R\) Arc\(TM\) 140T GPU \(16GB\)/);
  assert.match(html, /4 核 · Intel\(R\) Xeon\(R\) Gold 6148 CPU @ 2\.40GHz/);
  assert.match(html, /无独立 GPU/);
  assert.doesNotMatch(html, /未采集/);

  // Offline tencent shows AI assist troubleshoot button, online win does not.
  assert.match(html, /data-nodes-assist="h-tencent"/);
  assert.doesNotMatch(html, /data-nodes-assist="h-win"/);
  assert.match(html, /AI 助手排查/);
  setLocale('en-US');
});

test('HostsPanel renders refined 2-row cards without duplicate StatusDot text, shows hardware summary & AI assist, and HostDialog renders assist CTA on errors', () => {
  setLocale('zh-CN');
  const now = Date.now();
  const winHost: Host = {
    id: 'h-win',
    name: 'win',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: now,
    error: null,
    serverVersion: '0.1.62',
  };
  const tencentHost: Host = {
    id: 'h-tencent',
    name: 'tencent',
    kind: 'ssh',
    sshTarget: 'ubuntu@49.233.81.107',
    enabled: true,
    status: 'offline',
    hostReachable: true,
    errorKind: 'cli-missing',
    lastSeenAt: null,
    error: 'codex CLI was not found on the host',
    serverVersion: null,
  };
  const telemetry: Record<string, HostTelemetry | null> = {
    'h-win': {
      status: 'fresh',
      sampledAt: now,
      expiresAt: now + 15_000,
      cpuPercent: 24,
      load1: null,
      cpuCount: 16,
      cpuModel: 'Intel(R) Core(TM) Ultra 9 285H',
      memory: { usedBytes: 28 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, percent: 89 },
      disk: { mount: 'C:\\', usedBytes: 860 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3, percent: 86 },
      gpu: {
        name: 'Intel(R) Arc(TM) 140T GPU (16GB)',
        percent: 12,
        memoryUsedBytes: null,
        memoryTotalBytes: 4293918720,
        source: 'windows-wmi',
      },
      error: null,
    },
    'h-tencent': {
      status: 'fresh',
      sampledAt: now,
      expiresAt: now + 15_000,
      cpuPercent: 8,
      load1: 0.34,
      cpuCount: 4,
      cpuModel: 'Intel(R) Xeon(R) Gold 6148 CPU @ 2.40GHz',
      memory: { usedBytes: 1.7 * 1024 ** 3, totalBytes: 3.5 * 1024 ** 3, percent: 48 },
      disk: { mount: '/', usedBytes: 43 * 1024 ** 3, totalBytes: 63 * 1024 ** 3, percent: 69 },
      gpu: {
        status: 'none',
        name: null,
        percent: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        source: 'unavailable',
      },
      error: null,
    },
  };

  const matrix: HostProviderAuthMatrix = {
    generatedAt: now,
    groups: [
      {
        hostId: 'h-tencent',
        name: 'tencent',
        kind: 'ssh',
        providers: [
          {
            provider: 'codex',
            availability: 'missing',
            version: null,
            loginStatus: null,
            cachedAt: now,
            expiresAt: now + 60_000,
            stale: false,
            errorKind: 'cli-missing',
          },
        ],
      },
    ],
  };

  const snapshot = {
    user: { id: 'u1', username: 'admin', role: 'admin' },
    hosts: [winHost, tencentHost],
    displayHosts: [winHost, tencentHost],
    hostCounts: { total: 2, online: 2, degraded: 1, attention: 0, disabled: 0 },
    logicalProjects: [],
    telemetry,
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
  } as unknown as SettingsPanelSnapshot;
  const noop = () => undefined;
  const actions = new Proxy({}, { get: () => noop }) as unknown as SettingsPanelActions;

  const html = renderToStaticMarkup(createElement(HostsPanel, { snapshot, actions }));

  // Compact header status pill & 2-row desktop cards
  assert.match(html, /hosts-section-head__title/);
  assert.match(html, /hosts-section-count[^>]*>2\/2 在线 · 1 个缺少 CLI</);
  assert.match(html, /data-settings-host-card="h-win"/);
  assert.match(html, /data-settings-host-card="h-tencent"/);

  // StatusDot has no duplicate text label: "在线" appears once in win card (not twice!)
  assert.match(html, /class="status-dot status-dot--ok"[^>]*aria-label="在线"><span class="status-dot__dot"[^>]*><\/span><\/span>/);
  assert.equal((html.match(/>在线</g) ?? []).length, 1);

  // Hardware strip shows CPU cores+model, full GPU model on win, honest "无独立 GPU" on tencent
  assert.match(html, /16 核 · Intel\(R\) Core\(TM\) Ultra 9 285H/);
  assert.match(html, /Intel\(R\) Arc\(TM\) 140T GPU \(16GB\)/);
  assert.match(html, /4 核 · Intel\(R\) Xeon\(R\) Gold 6148 CPU @ 2\.40GHz/);
  assert.match(html, /无独立 GPU/);
  assert.doesNotMatch(html, /未采集/);

  // AI troubleshoot CTA renders on degraded tencent (both host card and provider-auth group), not on healthy win
  assert.match(html, /data-settings-host-assist="h-tencent"/);
  assert.doesNotMatch(html, /data-settings-host-assist="h-win"/);
  assert.match(html, /data-provider-auth-assist="h-tencent"/);

  // HostDialog shows AI assist CTA when host has stored error
  const dialogHtml = renderToStaticMarkup(
    createElement(HostDialog, {
      host: tencentHost,
      onClose: () => {},
      onSaved: () => {},
      onDeleted: () => {},
    }),
  );
  assert.match(dialogHtml, /data-testid="host-dialog-assist-btn"/);
  assert.match(dialogHtml, /AI 助手排查/);
  setLocale('en-US');
});

test('58-hosts-telemetry-ui.css enforces semantic theme.css vars, zero color literals, zero static color transitions, and <= 800 lines', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  const cssPath = path.join(stylesDir, 'components/58-hosts-telemetry-ui.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800, '58-hosts-telemetry-ui.css must be <= 800 lines');

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'zero hex color literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'zero rgb/hsl literals');
  assert.equal(/-webkit-line-clamp\s*:/.test(clean), false, 'CPU/GPU full-model wrap must not clamp to 2 lines');
  assert.match(
    clean,
    /\.nodes-metric__detail--wrap\s*\{[^}]*display:\s*block;[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*anywhere;/s,
  );

  const usedVars = [...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]))];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'all vars in 58-hosts-telemetry-ui.css must exist in theme.css');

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
});

test('ConsoleView & useDraftSession wire sovrel:launch-assist-session to open a local Agent draft with focus', () => {
  const bridgeSrc = fs.readFileSync(
    path.resolve(here, '../src/views/console/useDraftSession.ts'),
    'utf8',
  );
  const consoleSrc = fs.readFileSync(path.resolve(here, '../src/views/ConsoleView.tsx'), 'utf8');
  const draftViewSrc = fs.readFileSync(
    path.resolve(here, '../src/components/DraftSessionView.tsx'),
    'utf8',
  );
  const draftSessionSrc = fs.readFileSync(
    path.resolve(here, '../src/lib/draftSession.ts'),
    'utf8',
  );
  assert.match(bridgeSrc, /SOVREL_LAUNCH_ASSIST_SESSION_EVENT/);
  assert.match(bridgeSrc, /host\.kind === 'local'/);
  assert.match(consoleSrc, /useAssistSessionBridge/);
  assert.match(draftViewSrc, /scheduleDraftInputFocus/);
  assert.match(draftSessionSrc, /requestAnimationFrame/);
  assert.match(draftSessionSrc, /setSelectionRange/);
});

test('HostsPanel layout keeps compact section status pill and legible 2-row cards in light and dark themes', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for HostsPanel layout check');
    return;
  }

  setLocale('zh-CN');
  const now = Date.now();
  const winHost: Host = {
    id: 'h-win',
    name: 'win',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: now,
    error: null,
    serverVersion: '0.1.62',
  };
  const tencentHost: Host = {
    id: 'h-tencent',
    name: 'tencent',
    kind: 'ssh',
    sshTarget: 'ubuntu@49.233.81.107',
    enabled: true,
    status: 'offline',
    hostReachable: true,
    errorKind: 'cli-missing',
    lastSeenAt: null,
    error: 'codex CLI was not found on the host',
    serverVersion: null,
  };
  const snapshot = {
    user: { id: 'u1', username: 'admin', role: 'admin' },
    hosts: [winHost, tencentHost],
    displayHosts: [winHost, tencentHost],
    hostCounts: { total: 2, online: 2, degraded: 1, attention: 0, disabled: 0 },
    logicalProjects: [],
    telemetry: {
      'h-win': {
        status: 'fresh',
        sampledAt: now,
        expiresAt: now + 15_000,
        cpuPercent: 24,
        load1: null,
        cpuCount: 16,
        cpuModel: 'Intel(R) Core(TM) Ultra 9 285H',
        memory: { usedBytes: 28 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, percent: 89 },
        disk: { mount: 'C:\\', usedBytes: 860 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3, percent: 86 },
        gpu: {
          name: 'Intel(R) Arc(TM) 140T GPU (16GB)',
          percent: 12,
          memoryUsedBytes: null,
          memoryTotalBytes: 4293918720,
          source: 'windows-wmi',
        },
        error: null,
      },
      'h-tencent': {
        status: 'fresh',
        sampledAt: now,
        expiresAt: now + 15_000,
        cpuPercent: 8,
        load1: 0.34,
        cpuCount: 4,
        cpuModel: 'Intel(R) Xeon(R) Gold 6148 CPU @ 2.40GHz',
        memory: { usedBytes: 1.7 * 1024 ** 3, totalBytes: 3.5 * 1024 ** 3, percent: 48 },
        disk: { mount: '/', usedBytes: 43 * 1024 ** 3, totalBytes: 63 * 1024 ** 3, percent: 69 },
        gpu: { status: 'none', name: null, percent: null, memoryUsedBytes: null, memoryTotalBytes: null, source: 'unavailable' },
        error: null,
      },
    },
    probes: {},
    samplingResources: false,
    probeBusyId: null,
    busy: false,
    providerAuth: { generatedAt: now, groups: [] },
    providerAuthBusy: false,
    providerAuthBusyTarget: null,
    providerAuthFeedback: '',
    providerAuthError: '',
    agents: [],
    agentName: '',
    agentToken: null,
    copied: false,
    revokeAgentFor: null,
  } as unknown as SettingsPanelSnapshot;
  const noop = () => undefined;
  const actions = new Proxy({}, { get: () => noop }) as unknown as SettingsPanelActions;
  const panelMarkup = renderToStaticMarkup(createElement(HostsPanel, { snapshot, actions }));
  const css = [loadCss('theme.css'), loadCss('components.css')].join('\n');
  const fullHtml = `<style>${css}</style><div class="settings-layer settings-page-layer"><aside class="settings-drawer settings-page"><div class="settings-scroll settings-page-scroll"><div class="settings-page-content"><div class="settings-panel">${panelMarkup}</div></div></div></aside></div>`;

  try {
    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1440, 390]) {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.setContent(fullHtml);
        await page.evaluate((nextTheme) => {
          document.documentElement.dataset.theme = nextTheme;
          document.documentElement.style.colorScheme = nextTheme;
        }, theme);
        const pillBox = await page.locator('.hosts-section-count').boundingBox();
        assert.ok(pillBox && pillBox.width > 40 && pillBox.width < 260, `compact pill width (${pillBox?.width}) must not stretch wide`);
        assert.equal(pillBox!.height, 22, 'compact pill height must stay 22px');
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow, false, `${theme} ${width}px must not overflow horizontally`);
        await page.close();
      }
    }
  } finally {
    await browser.close();
    setLocale('en-US');
  }
});
