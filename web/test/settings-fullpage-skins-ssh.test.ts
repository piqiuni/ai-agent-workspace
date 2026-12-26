import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale, tNow } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';
import '../src/i18n/dialogCatalogs';

setLocale('en-US');

import type { Host, SshConfigCandidate } from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  DEFAULT_CODE_DISPLAY,
  DEFAULT_UI_FONT_SIZE,
  THEME_SKINS,
  UI_FONT_SIZE_DEFAULT,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  applyFontPreset,
  initTheme,
  loadCodeDisplay,
  loadCustomUiFont,
  loadFontPreset,
  loadHostSshExtras,
  loadThemeSkin,
  loadUiFont,
  loadUiFontSize,
  removeHostSshExtras,
  saveHostSshExtras,
  setCodeDisplay,
  setThemeSkin,
  setUiFont,
  setUiFontSize,
  uiScalePercent,
} from '../src/lib/prefs';
import {
  buildSshConfigSnippet,
  composeSshTarget,
  deselectAllVisibleSshAliases,
  filterSshCandidates,
  invertVisibleSshAliases,
  parseSshTarget,
  selectAllVisibleSshAliases,
} from '../src/views/hostDialog/sshImportHelpers';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { HostDialog } = await import('../src/views/HostDialog');
const { SshImportPanel } = await import('../src/views/hostDialog/SshImportPanel');

function installMockStorageAndDocument() {
  const storage = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const dataset: Record<string, string> = {};

  configureDesktopBridge(
    createBrowserDesktopBridge({
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
    } as unknown as Window),
  );

  const prevDocument = (globalThis as Record<string, unknown>).document;
  (globalThis as Record<string, unknown>).document = {
    documentElement: {
      dataset,
      style: {
        colorScheme: '',
        setProperty: (name: string, value: string) => {
          styleProps.set(name, value);
        },
      },
    },
    querySelector: () => null,
  };

  return {
    storage,
    styleProps,
    dataset,
    restore: () => {
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        (globalThis as Record<string, unknown>).document = prevDocument;
      }
    },
  };
}

test('global scale, UI font, code display, and 8 theme skins persist and apply CSS tokens', () => {
  const env = installMockStorageAndDocument();
  try {
    assert.equal(THEME_SKINS.length, 8);
    assert.equal(loadThemeSkin(), 'sovrel-cyan');

    setThemeSkin('warm-paper');
    assert.equal(loadThemeSkin(), 'warm-paper');
    assert.equal(env.dataset.skin, 'warm-paper');

    assert.equal(UI_FONT_SIZE_DEFAULT, 18);
    assert.equal(DEFAULT_UI_FONT_SIZE, 18);
    assert.equal(UI_FONT_SIZE_MIN, 12);
    assert.equal(UI_FONT_SIZE_MAX, 26);
    assert.equal(loadUiFontSize(), 18);
    assert.equal(uiScalePercent(18), 100);

    const applied = setUiFontSize(26);
    assert.equal(applied, 26);
    assert.equal(loadUiFontSize(), 26);
    assert.equal(uiScalePercent(26), 144);
    assert.equal(env.styleProps.get('--ui-scale'), '1.444');
    assert.equal(env.styleProps.get('--fs-body'), '26px');
    assert.equal(env.styleProps.get('--fs-md'), '26px');
    assert.equal(env.styleProps.get('--fs-xs'), '18.1px');
    assert.equal(env.styleProps.get('--fs-lg'), '30.3px');
    assert.equal(env.styleProps.get('--fs-xl'), '37.5px');

    // App boot calls applyFontPreset(loadFontPreset()); it must preserve custom slider size.
    applyFontPreset(loadFontPreset());
    assert.equal(env.styleProps.get('--fs-body'), '26px');

    setUiFont('custom', '"IBM Plex Sans"; background: red;');
    assert.equal(loadUiFont(), 'custom');
    assert.match(loadCustomUiFont(), /IBM Plex Sans/);
    assert.doesNotMatch(env.styleProps.get('--ui-font') ?? '', /[;{}]/);

    const nextCode = setCodeDisplay({
      font: 'jetbrains',
      size: 16,
      lineHeight: 1.7,
      wrap: true,
      tabSize: 4,
    });
    assert.deepEqual(nextCode, {
      ...DEFAULT_CODE_DISPLAY,
      font: 'jetbrains',
      size: 16,
      lineHeight: 1.7,
      wrap: true,
      tabSize: 4,
    });
    assert.deepEqual(loadCodeDisplay(), nextCode);
    assert.equal(env.styleProps.get('--fs-code'), '16px');
    assert.equal(env.styleProps.get('--code-line-height'), '1.7');
    assert.equal(env.styleProps.get('--code-tab-size'), '4');
    assert.equal(env.styleProps.get('--code-white-space'), 'pre-wrap');
    assert.equal(env.dataset.codeWrap, 'on');

    // initTheme reapplies all saved preferences on reload.
    env.styleProps.clear();
    initTheme();
    assert.equal(env.dataset.skin, 'warm-paper');
    assert.equal(env.styleProps.get('--fs-body'), '26px');
    assert.equal(env.styleProps.get('--fs-code'), '16px');
    assert.equal(env.dataset.codeWrap, 'on');
  } finally {
    env.restore();
  }
});

test('per-host extended SSH metadata persists and generates ~/.ssh/config snippet without secrets', () => {
  const env = installMockStorageAndDocument();
  try {
    assert.equal(loadHostSshExtras('host-99').proxyJump, '');
    saveHostSshExtras('host-99', {
      proxyJump: 'ops@bastion:22',
      forwardAgent: true,
      connectTimeout: '15',
      serverAliveInterval: '30',
      strictHostKeyChecking: 'accept-new',
      defaultWorkdir: '/srv/app',
    });

    const loaded = loadHostSshExtras('host-99');
    assert.equal(loaded.proxyJump, 'ops@bastion:22');
    assert.equal(loaded.forwardAgent, true);
    assert.equal(loaded.connectTimeout, '15');
    assert.equal(loaded.serverAliveInterval, '30');
    assert.equal(loaded.strictHostKeyChecking, 'accept-new');
    assert.equal(loaded.defaultWorkdir, '/srv/app');

    const snippet = buildSshConfigSnippet({
      alias: 'prod box',
      sshTarget: 'deploy@10.20.30.40',
      sshPort: '2222',
      sshKeyPath: '~/.ssh/id_ed25519',
      sshKnownHostsPath: '~/.ssh/known_hosts_prod',
      extras: loaded,
    });
    assert.match(snippet, /^Host prod-box/m);
    assert.match(snippet, /HostName 10\.20\.30\.40/);
    assert.match(snippet, /User deploy/);
    assert.match(snippet, /Port 2222/);
    assert.match(snippet, /IdentityFile ~\/\.ssh\/id_ed25519/);
    assert.match(snippet, /ProxyJump ops@bastion:22/);
    assert.match(snippet, /ForwardAgent yes/);
    assert.match(snippet, /ConnectTimeout 15/);
    assert.match(snippet, /ServerAliveInterval 30/);
    assert.match(snippet, /StrictHostKeyChecking accept-new/);

    assert.deepEqual(parseSshTarget('ubuntu@1.2.3.4'), { user: 'ubuntu', hostName: '1.2.3.4' });
    assert.equal(composeSshTarget('ubuntu', '1.2.3.4'), 'ubuntu@1.2.3.4');

    removeHostSshExtras('host-99');
    assert.equal(loadHostSshExtras('host-99').proxyJump, '');
  } finally {
    env.restore();
  }
});

test('SSH Config import helpers support keyword search, select all, deselect all, and invert', () => {
  const candidates: SshConfigCandidate[] = [
    {
      alias: 'prod-web',
      aliases: ['prod-web'],
      target: 'deploy@10.0.1.10',
      hostName: '10.0.1.10',
      user: 'deploy',
      port: 2222,
      identityFile: '/keys/prod_ed25519',
    },
    {
      alias: 'staging-db',
      aliases: ['staging-db'],
      target: 'ops@10.0.2.20',
      hostName: '10.0.2.20',
      user: 'ops',
      port: 22,
      identityFile: null,
    },
    {
      alias: 'dev-gpu',
      aliases: ['dev-gpu'],
      target: 'ml@gpu.internal',
      hostName: 'gpu.internal',
      user: 'ml',
      port: 2200,
      identityFile: '/keys/gpu_rsa',
    },
  ];

  const filtered = filterSshCandidates(candidates, 'gpu');
  assert.deepEqual(
    filtered.map((item) => item.alias),
    ['dev-gpu'],
  );

  const byPort = filterSshCandidates(candidates, '2222');
  assert.deepEqual(
    byPort.map((item) => item.alias),
    ['prod-web'],
  );

  let selected = selectAllVisibleSshAliases(['prod-web'], filtered);
  assert.deepEqual(selected, ['prod-web', 'dev-gpu']);

  selected = deselectAllVisibleSshAliases(selected, filtered);
  assert.deepEqual(selected, ['prod-web']);

  selected = invertVisibleSshAliases(selected, candidates);
  assert.deepEqual(selected, ['staging-db', 'dev-gpu']);
});

test('SettingsDrawer renders full-page center with 5 skins, typography controls, and shortcuts', () => {
  const env = installMockStorageAndDocument();
  try {
    setCodeDisplay(DEFAULT_CODE_DISPLAY);
    const generalHtml = renderToStaticMarkup(
      createElement(SettingsDrawer, {
        user: { id: 'u1', username: 'alice', role: 'admin' },
        hosts: [],
        logicalProjects: [],
        onLogicalProjectsChange: () => {},
        onSetHostEnabled: async (h: Host) => h,
        onAddHost: () => {},
        onImportSshConfig: () => {},
        onEditHost: () => {},
        onClose: () => {},
        onAttentionMutedChange: () => {},
        onSignedOut: () => {},
        onNewSession: () => {},
        onDelegateTask: () => {},
        initialGroup: 'general',
      }),
    );

    assert.match(generalHtml, /data-settings-layout="fullpage"/);
    assert.doesNotMatch(generalHtml, /settings-page-back/);
    assert.match(generalHtml, /settings-page-search/);
    for (const skin of THEME_SKINS) {
      assert.match(generalHtml, new RegExp(`data-skin-option="${skin.value}"`));
    }
    assert.match(generalHtml, /id="settings-ui-font-size"/);
    assert.match(generalHtml, /id="settings-ui-font"/);
    assert.match(generalHtml, /id="settings-code-font"/);
    assert.match(generalHtml, /settings-code-preview/);

    const diagHtml = renderToStaticMarkup(
      createElement(SettingsDrawer, {
        user: { id: 'u1', username: 'alice', role: 'admin' },
        hosts: [],
        logicalProjects: [],
        onLogicalProjectsChange: () => {},
        onSetHostEnabled: async (h: Host) => h,
        onAddHost: () => {},
        onImportSshConfig: () => {},
        onEditHost: () => {},
        onClose: () => {},
        onAttentionMutedChange: () => {},
        onSignedOut: () => {},
        onNewSession: () => {},
        onDelegateTask: () => {},
        initialGroup: 'diagnostics',
      }),
    );
    assert.match(diagHtml, /settings-shortcuts-card/);
  } finally {
    env.restore();
  }
});

test('HostDialog renders 4 connection mode comparison cards and SshImportPanel batch toolbar', () => {
  const env = installMockStorageAndDocument();
  try {
    const dialogHtml = renderToStaticMarkup(
      createElement(HostDialog, {
        host: null,
        onClose: () => {},
        onSaved: () => {},
        onDeleted: () => {},
      }),
    );

    assert.match(dialogHtml, /data-testid="host-connection-guide"/);
    for (const mode of ['local', 'ssh', 'ws', 'local-proxy']) {
      assert.match(dialogHtml, new RegExp(`data-connection-mode="${mode}"`));
    }

    const importHtml = renderToStaticMarkup(
      createElement(SshImportPanel, {
        sshConfig: {
          source: '~/.ssh/config',
          candidates: [
            {
              alias: 'prod',
              aliases: ['prod'],
              target: 'root@1.2.3.4',
              hostName: '1.2.3.4',
              user: 'root',
              port: 2222,
              identityFile: '~/.ssh/id_ed25519',
            },
          ],
          skipped: [],
        },
        sshConfigBusy: false,
        sshConfigError: '',
        sshImportable: [
          {
            alias: 'prod',
            aliases: ['prod'],
            target: 'root@1.2.3.4',
            hostName: '1.2.3.4',
            user: 'root',
            port: 2222,
            identityFile: '~/.ssh/id_ed25519',
          },
        ],
        sshSelectedAliases: ['prod'],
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

    assert.match(importHtml, /ssh-import-search/);
    assert.match(importHtml, /Select all/);
    assert.match(importHtml, /Deselect all/);
    assert.match(importHtml, /Invert/);
  } finally {
    env.restore();
  }
});

test('settings stylesheets contain zero literal colors and load all 5 skins cleanly', () => {
  const theme = loadCss('theme.css');
  assert.match(theme, /:root\[data-skin="obsidian-slate"\]/);
  assert.match(theme, /:root\[data-skin="graphite-mono"\]/);
  assert.match(theme, /:root\[data-skin="warm-paper"\]/);
  assert.match(theme, /:root\[data-skin="nordic-frost"\]/);

  const components = loadCss('components.css');
  assert.doesNotMatch(components, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
