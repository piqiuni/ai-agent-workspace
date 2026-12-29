import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { THEME_SKINS, initTheme } from '../src/lib/prefs';
import {
  DEFAULT_APPEARANCE_STUDIO_PREFS,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  applyAppearanceStudioPrefs,
  clampSidebarWidth,
  loadAppearanceStudioPrefs,
  resetAppearanceStudioPrefs,
  setAppearanceStudioPrefs,
} from '../src/lib/uiAppearancePrefs';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import { setLocale } from '../src/i18n/store';

Object.assign(globalThis, { React });

const { AppearanceLayoutCard } = await import('../src/views/settings/AppearanceLayoutCard');

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(testDir, '../src/styles');

test('#191 sidebar width defaults to 340px with 260-560px clamp and tighter indentation tokens', () => {
  assert.equal(SIDEBAR_WIDTH_DEFAULT, 340);
  assert.equal(SIDEBAR_WIDTH_MIN, 260);
  assert.equal(SIDEBAR_WIDTH_MAX, 560);
  assert.equal(clampSidebarWidth(100), 260);
  assert.equal(clampSidebarWidth(900), 560);
  assert.equal(clampSidebarWidth(420), 420);

  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  assert.match(themeCss, /--rail-row-indent:\s*8px/);
  assert.match(themeCss, /var\(--rail-width,\s*340px\)/);

  const paseoCss = fs.readFileSync(path.join(stylesDir, 'components/32-paseo-nav.css'), 'utf8');
  assert.match(paseoCss, /\.paseo-workspaces\s*\{[^}]*margin-left:\s*6px/);

  const taskWsCss = fs.readFileSync(path.join(stylesDir, 'components/53-task-workspaces.css'), 'utf8');
  assert.match(taskWsCss, /\.task-ws-list\s*\{[^}]*margin-left:\s*13px/);
});

test('#191 THEME_SKINS includes emerald-forest, rose-pine, and tokyo-night in both dark and light modes', () => {
  assert.equal(THEME_SKINS.length, 8);
  const skinsCss = fs.readFileSync(path.join(stylesDir, 'skins.css'), 'utf8');
  const accentsCss = fs.readFileSync(path.join(stylesDir, 'accents.css'), 'utf8');
  for (const id of ['emerald-forest', 'rose-pine', 'tokyo-night'] as const) {
    assert.ok(THEME_SKINS.some((s) => s.value === id));
    assert.match(skinsCss, new RegExp(`:root\\[data-skin="${id}"\\]`));
    assert.match(skinsCss, new RegExp(`:root\\[data-theme="light"\\]\\[data-skin="${id}"\\]`));
  }
  for (const accent of ['cyan', 'indigo', 'emerald', 'amber', 'rose', 'violet'] as const) {
    assert.match(accentsCss, new RegExp(`:root\\[data-accent="${accent}"\\]`));
  }
});

test('#191 uiAppearancePrefs applies DOM datasets, CSS variables, and migrates untouched 272px rail width', () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const store = new Map<string, string>();
  const styleProps = new Map<string, string>();
  const dataset: Record<string, string | undefined> = {};

  store.set('codex.prefs.railWidth', '272');
  const mockWindow = {
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    dispatchEvent: () => true,
  };
  (globalThis as Record<string, unknown>).window = mockWindow;
  (globalThis as Record<string, unknown>).document = {
    querySelector: () => null,
    documentElement: {
      dataset,
      style: {
        setProperty: (k: string, v: string) => styleProps.set(k, v),
        removeProperty: (k: string) => styleProps.delete(k),
      },
    },
  };
  configureDesktopBridge(createBrowserDesktopBridge());

  try {
    const initial = loadAppearanceStudioPrefs();
    assert.equal(initial.sidebarWidth, 340, 'legacy 272 migrates to 340 once');

    const updated = setAppearanceStudioPrefs({
      accentPreset: 'emerald',
      uiDensity: 'compact',
      chatWidth: 'wide',
      cornerRadius: 'rounded',
      messageStyle: 'bubbles',
      compactSidebarIndent: false,
      sidebarWidth: 400,
    });
    assert.equal(updated.sidebarWidth, 400);
    assert.equal(dataset.accent, 'emerald');
    assert.equal(dataset.density, 'compact');
    assert.equal(dataset.chatWidth, 'wide');
    assert.equal(dataset.radius, 'rounded');
    assert.equal(dataset.messageStyle, 'bubbles');
    assert.equal(dataset.sidebarIndent, 'relaxed');
    assert.equal(styleProps.get('--chat-max-width'), '1080px');
    assert.equal(styleProps.get('--radius'), '12px');

    initTheme();
    assert.equal(dataset.accent, 'emerald');

    const reset = resetAppearanceStudioPrefs();
    assert.deepEqual(reset, DEFAULT_APPEARANCE_STUDIO_PREFS);
    assert.equal(dataset.accent, undefined);
    assert.equal(dataset.chatWidth, undefined);
    assert.equal(styleProps.get('--chat-max-width'), undefined);
    assert.equal(styleProps.get('--rail-row-indent'), '8px');
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as Record<string, unknown>).document;
    else (globalThis as Record<string, unknown>).document = prevDocument;
    configureDesktopBridge(createBrowserDesktopBridge());
    applyAppearanceStudioPrefs(DEFAULT_APPEARANCE_STUDIO_PREFS);
  }
});

test('#191 AppearanceLayoutCard and LivePreview render studio controls and 61-appearance-studio.css obeys CSS hygiene', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(createElement(AppearanceLayoutCard));
  assert.match(html, /data-testid="appearance-studio-card"/);
  assert.match(html, /data-testid="appearance-live-preview"/);
  assert.match(html, /data-accent-option="emerald"/);
  assert.match(html, /data-chat-width-option="wide"/);
  assert.match(html, /id="settings-sidebar-width"/);

  const themeRaw = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const definedVars = new Set(Array.from(themeRaw.matchAll(/(--[a-z0-9-]+)\s*:/gi), (m) => m[1]));
  definedVars.add('--chat-max-width');
  definedVars.add('--rail-row-min');
  definedVars.add('--density-row-pad-y');
  definedVars.add('--density-card-pad');
  definedVars.add('--density-gap');
  definedVars.add('--density-turn-gap');
  definedVars.add('--density-section-gap');

  const cssRaw = fs.readFileSync(path.join(stylesDir, 'components/61-appearance-studio.css'), 'utf8');
  assert.doesNotMatch(cssRaw, /#[0-9a-f]{3,8}\b|rgb\(|rgba\(|hsl\(/i, 'no literal colors');
  const usedVars = Array.from(cssRaw.matchAll(/var\(\s*(--[a-z0-9-]+)/gi), (m) => m[1]);
  assert.deepEqual(
    usedVars.filter((v) => !definedVars.has(v)),
    [],
    'all vars in 61-appearance-studio.css must exist in theme.css',
  );
  setLocale('en-US');
});
