import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { chromium } from 'playwright-core';
import { setLocale } from '../src/i18n/store';

setLocale('en-US');

import type { ApprovalInboxItem } from '../src/lib/approvalInbox';
import type { Host, LogicalProject } from '../src/lib/api';
import type { RailProps } from '../src/components/Rail';
import {
  THEME_MODES,
  loadThemeMode,
  resolveThemeMode,
  setThemeMode,
  terminalTheme,
} from '../src/lib/prefs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import { applyLocalHostSetup } from '../src/lib/localSetup';
import { loadCss } from './cssStyles';

// The tsx test loader uses the classic JSX transform, while Vite uses react-jsx.
Object.assign(globalThis, { React });
const { Rail } = await import('../src/components/Rail');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');
const { WorkspaceTabBar } = await import('../src/components/WorkspaceTabBar');
const { WorkspaceOnboardingCard } = await import(
  '../src/components/WorkspaceOnboardingCard'
);
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { ApprovalRow } = await import('../src/views/ApprovalInboxDialog');
const { NewSessionDialog } = await import('../src/views/NewSessionDialog');

const here = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.resolve(here, '../../artifacts/light-theme-interactions-20261202');
const themeCss = loadCss('theme.css');
const componentCss = loadCss('components.css');
const styles = [themeCss, componentCss].join('\n');

const host: Host = {
  id: 'studio-host',
  name: 'Studio host',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1,
  error: null,
  serverVersion: '0.172.0',
};

const project = {
  id: 'project-alpha',
  name: 'Workspace alpha',
  workspaces: [],
} as LogicalProject;

const callbacks = {
  onSearch: () => {},
  onRetrySessions: () => {},
  onArchivedView: () => {},
  onHostFilter: () => {},
  onProviderFilter: () => {},
  onStatusFilter: () => {},
  onProjectFilter: () => {},
  onSelectSession: () => {},
  onToggleArchive: () => {},
  onNewSession: () => {},
  onOpenWorkspace: () => {},
  onAddHost: () => {},
  onEditHost: () => {},
  onOpenSettings: () => {},
};

function railMarkup(): string {
  return renderToStaticMarkup(
    createElement(Rail, {
      user: { id: 'user-1', username: 'polish', role: 'admin' },
      hosts: [host],
      sessionsByHost: new Map([
        [
          host.id,
          [
            {
              id: 'session-alpha',
              hostId: host.id,
              title: 'Review light theme',
              status: 'idle',
              updatedAt: 1,
              cwd: '/srv/workspace-alpha',
            },
          ],
        ],
      ]),
      loadingSessions: false,
      projectsByHost: new Map(),
      logicalProjects: [],
      archivedView: false,
      hostFilter: 'all',
      providerFilter: 'all',
      statusFilter: 'all',
      projectFilter: 'all',
      search: '',
      selectedSessionId: 'session-alpha',
      selectedHostId: host.id,
      unread: new Set(),
      runningStarts: new Map(),
      indexWarning: null,
      drawer: false,
      ...callbacks,
    } as RailProps),
  );
}

function tabsMarkup(): string {
  return renderToStaticMarkup(
    createElement(WorkspaceTabBar, {
      items: [
        {
          id: 'agent:studio-host:session-alpha',
          kind: 'agent',
          title: 'Review light theme',
          running: true,
          approval: false,
          dormant: false,
        },
      ],
      activeId: 'agent:studio-host:session-alpha',
      compact: false,
      onSelect: () => {},
      onClose: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
}

function headerMarkup(): string {
  return renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      approvalCount: 1,
      onOpenInbox: () => {},
      inspector: 'changes',
      inspectorOpen: true,
      onInspector: () => {},
      onOpenSettings: () => {},
      showSettings: true,
    }),
  );
}

function onboardingMarkup(): string {
  return renderToStaticMarkup(
    createElement(WorkspaceOnboardingCard, {
      scopeHostName: host.name,
      hostCount: 1,
      visibleSessionCount: 1,
      cliProbe: { status: 'ready', detail: 'Codex ready on Studio host' },
      onCheckCli: () => {},
      onAddHost: () => {},
      onNewSession: () => {},
    }),
  );
}

function consoleMarkup(): string {
  return `
    <div class="console" style="--rail-width:272px">
      ${railMarkup()}
      <div class="pane-splitter pane-splitter--rail"></div>
      <main class="workbench">
        ${headerMarkup()}
        ${tabsMarkup()}
        <div class="workbench-empty">${onboardingMarkup()}</div>
      </main>
    </div>`;
}

function settingsMarkup(): string {
  return renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'user-1', username: 'polish', role: 'admin' },
      hosts: [host],
      logicalProjects: [project],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async () => host,
      onAddHost: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'general',
    }),
  );
}

function approvalMarkup(): string {
  const item: ApprovalInboxItem = {
    key: 'studio-host:15df1c75',
    hostId: '15df1c75-aaaa-bbbb-cccc-ddddeeeeffff',
    hostName: 'Studio host',
    hostStatus: 'online',
    requestId: 'request-1',
    method: 'item/commandExecution/requestApproval',
    kind: 'command',
    threadId: '9a0b1c2d-1111-2222-3333-444455556666',
    summary: 'Run the verification command',
    turnId: 'turn-12345678',
    itemId: 'item-12345678',
    requestedAt: Date.now(),
  };
  return `
    <div class="dialog-layer">
      <div class="dialog approval-inbox">
        <header class="dialog-head"><h2>Approval inbox</h2></header>
        <div class="dialog-body">
          <div class="approval-inbox-list approval-inbox-actionable">
            ${renderToStaticMarkup(createElement(ApprovalRow, { item, onOpen: () => {} }))}
          </div>
        </div>
      </div>
    </div>`;
}

function newSessionMarkup(): string {
  return renderToStaticMarkup(
    createElement(NewSessionDialog, {
      hosts: [host],
      projects: [],
      initialHostId: host.id,
      initialProvider: 'codex',
      initialCwd: '/srv/workspace-alpha',
      onClose: () => {},
      onCreated: () => {},
    }),
  );
}

function bootScript(): string {
  const html = fs.readFileSync(path.join(here, '../index.html'), 'utf8');
  const boot = html.match(/<script\s+src="\/theme-boot\.js"[^>]*>\s*<\/script>/i);
  assert.ok(boot, 'index.html must reference the CSP-safe /theme-boot.js first-paint script');
  const react = html.match(
    /<script\s+type="module"[^>]*src="\/src\/main\.tsx"[^>]*>\s*<\/script>/i,
  );
  assert.ok(react, 'index.html must keep the React module entrypoint');
  assert.ok(
    html.indexOf(boot[0]) < html.indexOf(react[0]),
    'the theme boot script must run before React mounts',
  );
  const inline = Array.from(html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)).filter(
    ([, attributes]) => !/\bsrc=/i.test(attributes),
  );
  assert.equal(inline.length, 0, 'CSP forbids an inline theme boot script');
  return fs.readFileSync(path.join(here, '../public/theme-boot.js'), 'utf8');
}

function runBootTheme(stored: string | null, prefersLight: boolean) {
  const meta = { content: '', setAttribute(_name: string, value: string) { this.content = value; } };
  const root = { dataset: {} as Record<string, string>, style: { colorScheme: '' } };
  const context = {
    localStorage: { getItem: () => stored },
    window: { matchMedia: () => ({ matches: prefersLight }) },
    document: {
      documentElement: root,
      querySelector: () => meta,
    },
  };
  vm.runInNewContext(bootScript(), context);
  return { theme: root.dataset.theme, colorScheme: root.style.colorScheme, meta: meta.content };
}

function lightTokens(): string {
  return themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/)?.[1] ?? '';
}

function tokenValue(block: string, name: string): string {
  return block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim() ?? '';
}

function luminance(value: string): number {
  const match = value.match(/^#([0-9a-f]{6})$/i);
  assert.ok(match, `expected a six-digit hex color, got ${value}`);
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(match[1].slice(offset, offset + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(first: string, second: string): number {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('light theme uses the approved neutral palette and semantic CSS only', () => {
  const light = lightTokens();
  assert.equal(tokenValue(light, '--topbar-bg'), '#e7ebf2');
  assert.equal(tokenValue(light, '--rail'), '#f0f3f8');
  assert.equal(tokenValue(light, '--bg'), '#f6f8fb');
  assert.equal(tokenValue(light, '--raised'), '#ffffff');
  assert.equal(tokenValue(light, '--hover'), '#e8edf5');
  assert.equal(tokenValue(light, '--line'), 'rgba(15, 23, 42, 0.11)');
  assert.equal(tokenValue(light, '--line-strong'), 'rgba(15, 23, 42, 0.18)');
  assert.equal(tokenValue(light, '--text'), '#141923');
  assert.equal(tokenValue(light, '--muted'), '#5a6475');
  assert.doesNotMatch(componentCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});

test('light theme disabled and status colors meet WCAG AA contrast', () => {
  const light = lightTokens();
  for (const [foreground, background] of [
    ['--disabled-text', '--disabled-bg'],
    ['--muted', '--bg'],
    ['--danger-text', '--bg'],
    ['--ok-text', '--bg'],
    ['--warn-text', '--bg'],
  ]) {
    const ratio = contrastRatio(tokenValue(light, foreground), tokenValue(light, background));
    assert.ok(ratio >= 4.5, `${foreground} on ${background} is ${ratio.toFixed(2)}:1`);
  }
});

test('xterm theme follows light and dark preferences', () => {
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
  setThemeMode('light');
  assert.deepEqual(terminalTheme(), {
    background: '#fbfbfc',
    foreground: '#1f1f24',
    cursor: '#1f6fd0',
    selectionBackground: '#d3e6fb',
  });
  setThemeMode('dark');
  assert.deepEqual(terminalTheme(), {
    background: '#111111',
    foreground: '#d7d7d7',
    cursor: '#d7d7d7',
    selectionBackground: '#36516b',
  });
});

test('theme preference persists and system mode follows prefers-color-scheme', () => {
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

  assert.equal(loadThemeMode(), 'system');
  setThemeMode('light');
  assert.equal(storage.get('codex.prefs.theme'), 'light');
  assert.equal(loadThemeMode(), 'light');
  setThemeMode('dark');
  assert.equal(loadThemeMode(), 'dark');
  setThemeMode('system');
  assert.equal(loadThemeMode(), 'system');

  assert.equal(resolveThemeMode('system', true), 'light');
  assert.equal(resolveThemeMode('system', false), 'dark');
  assert.equal(resolveThemeMode('light', false), 'light');
  assert.equal(resolveThemeMode('dark', true), 'dark');
  assert.deepEqual(THEME_MODES.map((mode) => mode.value), ['system', 'light', 'dark']);
});

test('the boot script applies theme and theme-color before React mounts', () => {
  assert.deepEqual(runBootTheme(null, true), {
    theme: 'light',
    colorScheme: 'light',
    meta: '#ffffff',
  });
  assert.deepEqual(runBootTheme('dark', true), {
    theme: 'dark',
    colorScheme: 'dark',
    meta: '#141416',
  });
  assert.deepEqual(runBootTheme('light', false), {
    theme: 'light',
    colorScheme: 'light',
    meta: '#ffffff',
  });
});

test('terminal actions require a live session and closed inspectors are inactive', () => {
  const noSession = renderToStaticMarkup(
    createElement(WorkspaceTabBar, {
      items: [
        {
          id: 'service:studio-host:web',
          kind: 'service',
          title: 'Web UI',
          running: false,
          approval: false,
          dormant: false,
        },
      ],
      activeId: 'service:studio-host:web',
      compact: false,
      onSelect: () => {},
      onClose: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.match(noSession, /title="Open terminal \(no session\)"[^>]*disabled/);

  const withSession = renderToStaticMarkup(
    createElement(WorkspaceTabBar, {
      items: [
        {
          id: 'agent:studio-host:session-alpha',
          kind: 'agent',
          title: 'Review light theme',
          running: false,
          approval: false,
          dormant: false,
        },
      ],
      activeId: 'agent:studio-host:session-alpha',
      compact: false,
      onSelect: () => {},
      onClose: () => {},
      onNewSession: () => {},
      onOpenTerminal: () => {},
    }),
  );
  assert.match(withSession, /title="Open terminal"/);
  assert.doesNotMatch(withSession, /title="Open terminal"[^>]*disabled/);

  const closed = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      approvalCount: 0,
      onOpenInbox: () => {},
      inspector: 'changes',
      inspectorOpen: false,
      onInspector: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.doesNotMatch(closed, /inspector-switch__button is-active/);
  assert.doesNotMatch(closed, /aria-pressed="true"/);

  const unavailable = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      approvalCount: 0,
      onOpenInbox: () => {},
      inspector: 'changes',
      inspectorOpen: true,
      inspectorAvailable: { changes: false },
      onInspector: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.doesNotMatch(unavailable, /inspector-switch__button is-active/);
  assert.doesNotMatch(unavailable, /aria-pressed="true"/);

  const open = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Workspace alpha',
      railCollapsed: false,
      onToggleRail: () => {},
      approvalCount: 0,
      onOpenInbox: () => {},
      inspector: 'changes',
      inspectorOpen: true,
      onInspector: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(open, /inspector-switch__button is-active/);
  assert.match(open, /aria-pressed="true"/);
});

test('setting up the local Host probes the returned Host immediately', async () => {
  const order: string[] = [];
  const returned = { ...host, id: 'created-host', name: 'Created host' };
  const applied = await applyLocalHostSetup(
    async () => {
      order.push('ensure');
      return { host: returned };
    },
    (next) => {
      order.push(`apply:${next.id}`);
    },
    async (next) => {
      order.push(`probe:${next.id}`);
    },
  );
  assert.equal(applied.id, 'created-host');
  assert.deepEqual(order, ['ensure', 'apply:created-host', 'probe:created-host']);
});

test('light and dark fixtures stay legible without overflow', async (context) => {
  let browser;
  try {
    browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  } catch {
    context.skip('Chromium/Edge is unavailable for theme screenshots');
    return;
  }

  const fixtures = {
    console: consoleMarkup(),
    settings: settingsMarkup(),
    approval: approvalMarkup(),
    'new-session': newSessionMarkup(),
  };

  try {
    fs.mkdirSync(artifacts, { recursive: true });
    for (const theme of ['light', 'dark'] as const) {
      for (const width of [1440, 390]) {
        const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 900 } });
        for (const [name, markup] of Object.entries(fixtures)) {
          await page.setContent(`<style>${styles}</style>${markup}`);
          await page.evaluate((nextTheme) => {
            document.documentElement.dataset.theme = nextTheme;
            document.documentElement.style.colorScheme = nextTheme;
          }, theme);
          await page.waitForTimeout(50);

          const audit = (await page.evaluate(`(() => {
            const activeTheme = ${JSON.stringify(theme)};
            const parse = (value) => {
              const match = value.match(
                /rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?\\)/,
              );
              if (!match) return null;
              const alpha = match[4] === undefined ? 1 : Number(match[4]);
              if (alpha < 0.6) return null;
              const channels = [match[1], match[2], match[3]].map((part) => {
                const channel = Number(part) / 255;
                return channel <= 0.03928
                  ? channel / 12.92
                  : ((channel + 0.055) / 1.055) ** 2.4;
              });
              return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
            };
            const backgroundOf = (element) => {
              let current = element;
              while (current) {
                const value = parse(getComputedStyle(current).backgroundColor);
                if (value !== null) return value;
                current = current.parentElement;
              }
              return null;
            };
            let whiteOnWhite = 0;
            let darkBlocks = 0;
            let lightBlocks = 0;
            for (const element of Array.from(document.body.querySelectorAll('*'))) {
              const text = element.textContent?.trim() ?? '';
              if (text && element.children.length === 0) {
                const color = parse(getComputedStyle(element).color);
                const background = backgroundOf(element);
                if (color !== null && background !== null && color > 0.8 && background > 0.8) {
                  whiteOnWhite += 1;
                }
              }
              const rect = element.getBoundingClientRect();
              const background = parse(getComputedStyle(element).backgroundColor);
              if (rect.width * rect.height > 4000 && background !== null) {
                if (activeTheme === 'light' && background < 0.15) darkBlocks += 1;
                if (activeTheme === 'dark' && background > 0.9) lightBlocks += 1;
              }
            }
            return {
              whiteOnWhite,
              darkBlocks,
              lightBlocks,
              overflow: document.documentElement.scrollWidth > innerWidth,
            };
          })()`)) as {
            whiteOnWhite: number;
            darkBlocks: number;
            lightBlocks: number;
            overflow: boolean;
          };

          assert.equal(audit.overflow, false, `${name} ${theme} ${width} must not overflow horizontally`);
          assert.equal(audit.whiteOnWhite, 0, `${name} ${theme} ${width} must not paint white text on white`);
          if (theme === 'light') {
            assert.equal(audit.darkBlocks, 0, `${name} light ${width} must not retain dark panels`);
          } else {
            assert.equal(audit.lightBlocks, 0, `${name} dark ${width} must not retain light panels`);
          }
          await page.screenshot({
            path: path.join(artifacts, `${name}-${theme}-${width}.png`),
          });
        }
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('all 8 skins x dark/light modes meet WCAG AA contrast across 18 core token pairs', () => {
  const parseVars = (css: string, selectorRe: RegExp): Record<string, string> => {
    const vars: Record<string, string> = {};
    for (const match of css.matchAll(selectorRe)) {
      for (const decl of match[1].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
        vars[decl[1].trim()] = decl[2].trim();
      }
    }
    return vars;
  };
  const baseDark = parseVars(themeCss, /(?:^|\n):root\s*\{([\s\S]*?)\}/g);
  const baseLight = { ...baseDark, ...parseVars(themeCss, /:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/g) };
  const skins = [
    'sovrel-cyan',
    'obsidian-slate',
    'graphite-mono',
    'warm-paper',
    'nordic-frost',
    'emerald-forest',
    'rose-pine',
    'tokyo-night',
  ];
  const pairs: Array<[string, string]> = [
    ['--text', '--bg'],
    ['--text', '--rail'],
    ['--text', '--surface-raised'],
    ['--text', '--surface-recessed'],
    ['--text-soft', '--bg'],
    ['--muted', '--bg'],
    ['--muted', '--rail'],
    ['--muted', '--surface-raised'],
    ['--faint', '--bg'],
    ['--faint', '--rail'],
    ['--faint', '--surface-raised'],
    ['--accent-text', '--bg'],
    ['--accent-text', '--surface-selected'],
    ['--danger-text', '--bg'],
    ['--ok-text', '--bg'],
    ['--warn-text', '--bg'],
    ['--disabled-text', '--disabled-bg'],
    ['--on-accent', '--accent'],
  ];
  const resolveHex = (vars: Record<string, string>, token: string): string => {
    let val = vars[token] ?? '';
    let guard = 0;
    while (val.startsWith('var(') && guard < 5) {
      const ref = val.match(/^var\((--[a-z0-9-]+)\)/i)?.[1];
      if (!ref) break;
      val = vars[ref] ?? '';
      guard += 1;
    }
    return val;
  };

  for (const skin of skins) {
    for (const mode of ['dark', 'light'] as const) {
      const skinRe =
        mode === 'dark'
          ? new RegExp(`:root\\[data-skin="${skin}"\\]\\s*\\{([\\s\\S]*?)\\}`, 'g')
          : new RegExp(`:root\\[data-theme="light"\\]\\[data-skin="${skin}"\\]\\s*\\{([\\s\\S]*?)\\}`, 'g');
      const overrides = skin === 'sovrel-cyan' ? {} : parseVars(themeCss, skinRe);
      const merged = mode === 'dark' ? { ...baseDark, ...overrides } : { ...baseLight, ...overrides };
      for (const [fgVar, bgVar] of pairs) {
        const fg = resolveHex(merged, fgVar);
        const bg = resolveHex(merged, bgVar);
        const ratio = contrastRatio(fg, bg);
        assert.ok(
          ratio >= 4.5,
          `${skin} (${mode}) ${fgVar} (${fg}) on ${bgVar} (${bg}) is ${ratio.toFixed(2)}:1 (< 4.5:1)`,
        );
      }
    }
  }
});

