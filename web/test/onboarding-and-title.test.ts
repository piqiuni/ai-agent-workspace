import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import {
  DEFAULT_TAB_TITLE,
  formatTabTitle,
  tabTitleInputFromAttention,
} from '../src/lib/tabTitleStatus';
import {
  isOnboardingCompleted,
  markOnboardingCompleted,
  ONBOARDING_COMPLETED_KEY,
  resetOnboardingCompleted,
  resolveLocalHost,
  shouldAutoOpenOnboarding,
  type OnboardingCliItem,
} from '../src/views/onboarding/onboardingState';
import {
  buildPluginBundleJson,
  parsePluginBundleInput,
  PLUGIN_BUNDLE_SCHEMA,
} from '../src/views/shell/extensions/CatalogStudioTab';
import type { Host, PluginCatalogEntry } from '../src/lib/api';

Object.assign(globalThis, { React });
const { OnboardingWizard } = await import('../src/views/onboarding/OnboardingWizard');
const { CatalogStudioTab } = await import(
  '../src/views/shell/extensions/CatalogStudioTab'
);

class MemoryStore {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

test('formatTabTitle renders attention count dot, running indicator, and clean idle title', () => {
  assert.equal(formatTabTitle({ attentionCount: 0, runningCount: 0 }), DEFAULT_TAB_TITLE);
  assert.equal(formatTabTitle({ attentionCount: -3, runningCount: Number.NaN }), 'Sovrel');
  assert.equal(formatTabTitle({ attentionCount: 0, runningCount: 2 }), '◐ Sovrel');
  assert.equal(formatTabTitle({ attentionCount: 2, runningCount: 3 }), '(2) ● Sovrel');
  assert.equal(formatTabTitle({ attentionCount: 140, runningCount: 0 }), '(99+) ● Sovrel');
  assert.equal(
    formatTabTitle({ attentionCount: 1, baseTitle: 'Sovrel Dev' }),
    '(1) ● Sovrel Dev',
  );

  const fromSnapshot = tabTitleInputFromAttention({
    approvals: 2,
    failures: 1,
    completed: 3,
    running: 1,
    muted: false,
    completionSources: [{ provider: 'codex', source: 'turn-complete', reliable: true }],
  });
  assert.equal(fromSnapshot.attentionCount, 6);
  assert.equal(fromSnapshot.runningCount, 1);
  assert.equal(formatTabTitle(fromSnapshot), '(6) ● Sovrel');

  const cleared = tabTitleInputFromAttention({
    approvals: 0,
    failures: 0,
    completed: 0,
    running: 0,
    muted: false,
  });
  assert.equal(formatTabTitle(cleared), 'Sovrel');
});

test('onboarding completion storage and auto-open rules protect smoke tests and returning users', () => {
  const storage = new MemoryStore();
  assert.equal(isOnboardingCompleted(storage), false);

  // Brand-new real user auto-opens
  assert.equal(shouldAutoOpenOnboarding({ storage, search: '', webdriver: false }), true);
  // Playwright / automated browser does not get blocked
  assert.equal(shouldAutoOpenOnboarding({ storage, search: '', webdriver: true }), false);
  // Explicit query override forces open even under webdriver or completion
  assert.equal(
    shouldAutoOpenOnboarding({ storage, search: '?onboarding=1', webdriver: true }),
    true,
  );
  // Explicit suppression or quick compose suppresses
  assert.equal(
    shouldAutoOpenOnboarding({ storage, search: '?onboarding=0', webdriver: false }),
    false,
  );
  assert.equal(
    shouldAutoOpenOnboarding({ storage, search: '?quick=1', webdriver: false }),
    false,
  );

  // Marking completed persists under sovrel.onboarding.completed.v1
  markOnboardingCompleted(storage);
  assert.equal(storage.getItem(ONBOARDING_COMPLETED_KEY), '1');
  assert.equal(isOnboardingCompleted(storage), true);
  assert.equal(shouldAutoOpenOnboarding({ storage, search: '', webdriver: false }), false);

  // Resetting re-enables auto-open unless prior local preferences exist
  resetOnboardingCompleted(storage);
  assert.equal(shouldAutoOpenOnboarding({ storage, search: '', webdriver: false }), true);
  storage.setItem('codex.prefs.theme', 'dark');
  assert.equal(shouldAutoOpenOnboarding({ storage, search: '', webdriver: false }), false);
});

test('resolveLocalHost prefers enabled local host and falls back gracefully', () => {
  const sshHost: Host = {
    id: 'h-ssh',
    name: 'Remote Dev',
    kind: 'ssh',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
  const localHost: Host = {
    id: 'h-local',
    name: 'This PC',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: 1,
    error: null,
    serverVersion: null,
  };
  assert.equal(resolveLocalHost([]), null);
  assert.equal(resolveLocalHost([sshHost, localHost])?.id, 'h-local');
  assert.equal(resolveLocalHost([sshHost])?.id, 'h-ssh');
});

test('OnboardingWizard renders all 4 steps cleanly in zh-CN and en-US with zero missing keys', () => {
  const sampleProbes: OnboardingCliItem[] = [
    { provider: 'codex', label: 'Codex', availability: 'available', version: '0.172.0', error: null },
    { provider: 'claude-code', label: 'Claude Code', availability: 'missing', version: null, error: null },
    { provider: 'agy', label: 'AGY', availability: 'available', version: '1.2.0', error: null },
  ];

  // Closed state renders empty
  const closedHtml = renderToStaticMarkup(
    createElement(OnboardingWizard, { initialOpen: false, autoProbe: false }),
  );
  assert.equal(closedHtml, '');

  for (const locale of ['zh-CN', 'en-US'] as const) {
    setLocale(locale);
    for (const step of [1, 2, 3, 4, 5] as const) {
      const html = renderToStaticMarkup(
        createElement(OnboardingWizard, {
          initialOpen: true,
          initialStep: step,
          initialProbes: sampleProbes,
          initialHostName: 'Local Dev',
          autoProbe: false,
        }),
      );
      assert.match(html, /data-testid="onboarding-wizard"/);
      assert.match(html, new RegExp(`data-onboarding-step="${step}"`));
      assert.doesNotMatch(html, /⟦/, `${locale} step ${step} has missing i18n key`);
      if (step === 2) {
        assert.match(html, /0\.172\.0/);
        assert.match(html, /npm i -g @anthropic-ai\/claude-code/);
      }
      if (step === 4) {
        assert.match(html, /data-testid="onboarding-appearance-preview"/);
        assert.match(html, /data-onboarding-theme="dark"/);
        assert.match(html, /data-onboarding-font="large"/);
      }
      if (step === 5) {
        assert.match(html, /Alt \+ 1\.\.5/);
        assert.match(html, /Ctrl \+ \\/);
        assert.match(html, /Ctrl \+ Shift \+ Space/);
        assert.match(html, /data-testid="onboarding-finish"/);
      }
    }
  }
  setLocale('zh-CN');
});

test('plugin bundle JSON export/import helpers and CatalogStudioTab bundle studio render cleanly', () => {
  setLocale('en-US');
  const entries: PluginCatalogEntry[] = [
    {
      id: 'superpowers-tdd',
      version: '1.0.0',
      displayName: 'Superpowers TDD',
      description: 'TDD prompts.',
      entrySlot: 'extensions',
      capabilities: ['prompt-templates'],
      installed: true,
      manifest: { schemaVersion: 'sovrel-plugin-v2', id: 'superpowers-tdd' },
    },
    {
      id: 'security-audit-pack',
      version: '1.0.0',
      displayName: 'Security Audit Pack',
      description: 'Security prompts and usage widget.',
      entrySlot: 'extensions',
      capabilities: ['prompt-templates', 'status-widgets'],
      installed: false,
      manifest: { schemaVersion: 'sovrel-plugin-v2', id: 'security-audit-pack' },
    },
  ];

  const installedOnly = buildPluginBundleJson(entries, true);
  assert.equal(installedOnly.count, 1);
  const parsedInstalled = JSON.parse(installedOnly.json) as {
    schemaVersion: string;
    plugins: Array<{ id: string }>;
  };
  assert.equal(parsedInstalled.schemaVersion, PLUGIN_BUNDLE_SCHEMA);
  assert.deepEqual(
    parsedInstalled.plugins.map((p) => p.id),
    ['superpowers-tdd'],
  );

  const allBundle = buildPluginBundleJson(entries, false);
  assert.equal(allBundle.count, 2);

  const okEnvelope = parsePluginBundleInput(allBundle.json);
  assert.equal(okEnvelope.ok, true);
  if (okEnvelope.ok) assert.equal(okEnvelope.manifests.length, 2);

  const okArray = parsePluginBundleInput(JSON.stringify([{ id: 'demo-pack' }]));
  assert.equal(okArray.ok, true);

  const badJson = parsePluginBundleInput('{broken');
  assert.equal(badJson.ok, false);
  if (!badJson.ok) assert.equal(badJson.reason, 'json');

  const emptyBundle = parsePluginBundleInput(JSON.stringify({ plugins: [] }));
  assert.equal(emptyBundle.ok, false);
  if (!emptyBundle.ok) assert.equal(emptyBundle.reason, 'empty');

  const html = renderToStaticMarkup(
    createElement(CatalogStudioTab, {
      catalog: entries,
      onInstalled: async () => {},
    }),
  );
  assert.match(html, /data-testid="plugin-bundle-studio"/);
  assert.match(html, /data-testid="plugin-bundle-export-installed"/);
  assert.match(html, /data-testid="plugin-bundle-export-all"/);
  assert.match(html, /data-testid="plugin-bundle-validate"/);
  assert.match(html, /data-testid="plugin-bundle-install"/);
  assert.doesNotMatch(html, /⟦/);
  setLocale('zh-CN');
});

test('Windows installer BMP assets, NSIS hooks, and Tauri config match strict specs', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, '../..');
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'src-tauri', 'tauri.conf.json'), 'utf8'),
  );

  // Frozen identifiers remain untouched
  assert.equal(tauriConf.productName, 'Sovrel');
  assert.equal(tauriConf.identifier, 'com.piqiuni.aiagentworkspace');
  assert.equal(
    tauriConf.bundle?.windows?.wix?.upgradeCode,
    '2718213F-6992-5E66-8172-10B33FFA5E34',
  );
  assert.equal(tauriConf.bundle?.windows?.nsis?.installMode, 'perMachine');

  // Modern visual assets & hooks are mounted
  assert.equal(tauriConf.bundle?.windows?.nsis?.headerImage, 'icons/nsis-header.bmp');
  assert.equal(tauriConf.bundle?.windows?.nsis?.sidebarImage, 'icons/nsis-sidebar.bmp');
  assert.equal(
    tauriConf.bundle?.windows?.nsis?.installerHooks,
    'installer/sovrel-nsis-hooks.nsh',
  );
  assert.equal(
    tauriConf.bundle?.windows?.nsis?.template,
    'installer/sovrel-installer.nsi',
  );
  assert.equal(tauriConf.bundle?.windows?.wix?.bannerPath, 'icons/wix-banner.bmp');
  assert.equal(tauriConf.bundle?.windows?.wix?.dialogImagePath, 'icons/wix-dialog.bmp');

  // Verify exact 24-bit uncompressed BMP headers & dimensions
  const expectedBmps: Array<[string, number, number]> = [
    ['nsis-header.bmp', 150, 57],
    ['nsis-sidebar.bmp', 164, 314],
    ['wix-banner.bmp', 493, 58],
    ['wix-dialog.bmp', 493, 312],
  ];
  for (const [file, width, height] of expectedBmps) {
    const buf = fs.readFileSync(path.join(repoRoot, 'src-tauri', 'icons', file));
    assert.equal(buf.toString('ascii', 0, 2), 'BM', `${file} must be a BMP`);
    assert.equal(buf.readInt32LE(18), width, `${file} width`);
    assert.equal(buf.readInt32LE(22), height, `${file} height`);
    assert.equal(buf.readUInt16LE(28), 24, `${file} 24-bit depth`);
    assert.equal(buf.readUInt32LE(30), 0, `${file} uncompressed BI_RGB`);
  }

  // NSIS hook script is silent-install safe (no blocking MessageBox) and stops running processes before overwrite
  const nsh = fs.readFileSync(
    path.join(repoRoot, 'src-tauri', 'installer', 'sovrel-nsis-hooks.nsh'),
    'utf8',
  );
  assert.match(nsh, /!macro NSIS_HOOK_PREINSTALL/);
  assert.match(nsh, /!macro NSIS_HOOK_POSTINSTALL/);
  assert.match(nsh, /taskkill\s+\/IM\s+"ai-agent-workspace\.exe"\s+\/T/);
  assert.doesNotMatch(nsh, /\bMessageBox\b/i);

  // Custom NSIS template skips redundant reinstall wizard for NSIS upgrades and runs fallback uninstall silently
  const nsi = fs.readFileSync(
    path.join(repoRoot, 'src-tauri', 'installer', 'sovrel-installer.nsi'),
    'utf8',
  );
  assert.match(nsi, /\$\{If\}\s+\$WixMode\s*=\s*0[\s\S]*\$\{OrIf\}\s+\$R0\s*=\s*1[\s\S]*Abort/);
  assert.match(nsi, /\/S\s+_\?=\$4/);
  assert.match(nsi, /!insertmacro NSIS_HOOK_PREINSTALL/);

  // Onboarding CSS has zero literal color values
  const onboardingCss = fs.readFileSync(
    path.join(repoRoot, 'web', 'src', 'styles', 'components', '40-onboarding.css'),
    'utf8',
  );
  assert.doesNotMatch(onboardingCss, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
