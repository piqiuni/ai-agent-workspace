import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { common as zhCommon } from '../src/i18n/locales/zh-CN/common';
import { common as enCommon } from '../src/i18n/locales/en-US/common';
import { DEFAULT_CODE_DISPLAY, THEME_SKINS, UI_FONT_STACKS } from '../src/lib/prefs';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
const { AppearanceControls } = await import('../src/views/settings/AppearanceControls');
const { SettingsQuickPopover } = await import('../src/views/shell/SettingsQuickPopover');

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');

function read(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), 'utf8');
}

test('misans-vf is installed, imported statically in main.tsx, and leads UI font stacks without legacy Windows fonts', () => {
  const pkg = JSON.parse(read('package.json')) as { dependencies?: Record<string, string> };
  assert.match(pkg.dependencies?.['misans-vf'] ?? '', /^\^?1\.0\.0$/);

  const misansCss = read('node_modules/misans-vf/lib/MiSans.min.css');
  const familyMatch = misansCss.match(/font-family:\s*"([^"]+)"/);
  assert.ok(familyMatch, 'MiSans.min.css must declare @font-face font-family');
  const family = familyMatch[1];
  assert.equal(family, 'MiSans');

  const mainTsx = read('web/src/main.tsx');
  assert.match(mainTsx, /import\s+['"]misans-vf\/lib\/MiSans\.min\.css['"]/);

  const themeCss = read('web/src/styles/theme.css');
  const uiFontMatch = themeCss.match(/--ui-font:\s*([^;]+);/);
  assert.ok(uiFontMatch, 'theme.css must declare --ui-font');
  const expectedStack = `"MiSans VF", "${family}", "Noto Sans SC", "HarmonyOS Sans SC", "Source Han Sans SC", system-ui, sans-serif`;
  assert.equal(uiFontMatch[1].trim(), expectedStack);
  assert.equal(UI_FONT_STACKS.system, expectedStack);
  assert.equal(UI_FONT_STACKS['cjk-sans'], expectedStack);
  assert.match(themeCss, /--fw-body:\s*330;/);
  assert.match(themeCss, /--fw-ui-strong:\s*450;/);

  for (const stack of [uiFontMatch[1], UI_FONT_STACKS.system, UI_FONT_STACKS['cjk-sans']]) {
    const misansVfIdx = stack.indexOf('"MiSans VF"');
    const misansIdx = stack.indexOf(`"${family}"`);
    const notoIdx = stack.indexOf('"Noto Sans SC"');
    const harmonyIdx = stack.indexOf('"HarmonyOS Sans SC"');
    assert.ok(misansVfIdx === 0, `expected "MiSans VF" first in ${stack}`);
    assert.ok(misansIdx > misansVfIdx, `expected "${family}" after "MiSans VF" in ${stack}`);
    assert.ok(notoIdx > -1 && harmonyIdx > notoIdx, `expected Noto Sans SC before HarmonyOS Sans SC in ${stack}`);
    assert.equal(stack.indexOf('Inter'), -1, `Inter must not appear in ${stack}`);
    assert.equal(stack.indexOf('Segoe UI'), -1, `Segoe UI must not appear in ${stack}`);
  }

  const ownedFiles = [
    'web/src/main.tsx',
    'web/src/styles/theme.css',
    'web/src/lib/prefs.ts',
    'web/src/views/settings/AppearanceControls.tsx',
    'web/src/i18n/locales/zh-CN/common.ts',
    'web/src/i18n/locales/en-US/common.ts',
    'web/src/styles/components.css',
    'web/src/components/Rail.tsx',
    'web/src/components/WorkspaceHistoryMenu.tsx',
    'web/src/components/WorkspaceTabBar.tsx',
    'web/src/styles/components/04-rail-tree.css',
    'web/src/styles/skins.css',
    'web/src/styles/components/81-settings-quick-popover.css',
    'web/src/styles/components/86-debox-polish.css',
    'web/src/views/shell/SettingsQuickPopover.tsx',
  ];
  for (const rel of ownedFiles) {
    const content = read(rel);
    assert.doesNotMatch(content, /Microsoft YaHei|SimSun/i, `${rel} must not reference legacy fonts`);
  }
});

test('AppearanceControls renders mirrored MiSans VF attribution in zh-CN and en-US', () => {
  assert.equal(
    zhCommon['common.fontAttribution'],
    '界面字体采用 MiSans VF（小米免费商用授权）',
  );
  assert.equal(
    enCommon['common.fontAttribution'],
    'UI font powered by MiSans VF (Xiaomi free commercial license)',
  );

  const props = {
    snapshot: {
      themeMode: 'dark' as const,
      themeSkin: 'sovrel-cyan' as const,
      fontPreset: 'medium' as const,
      uiFontSize: 18,
      uiFont: 'system' as const,
      customUiFont: '',
      codeDisplay: { ...DEFAULT_CODE_DISPLAY },
    },
    actions: {
      setThemeMode: () => {},
      setThemeSkin: () => {},
      setFontPreset: () => {},
      setUiFontSize: () => {},
      setUiFont: () => {},
      setCodeDisplay: () => {},
      resetAppearance: () => {},
    },
  };

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(createElement(AppearanceControls, props as never));
  assert.ok(zhHtml.includes(zhCommon['common.fontAttribution']));

  setLocale('en-US');
  const enHtml = renderToStaticMarkup(createElement(AppearanceControls, props as never));
  assert.ok(enHtml.includes(enCommon['common.fontAttribution']));
});

test('32-paseo-nav.css is statically imported after 32-context-menu.css with no dynamic imports left', () => {
  const componentsCss = read('web/src/styles/components.css');
  const contextIdx = componentsCss.indexOf("@import './components/32-context-menu.css';");
  const paseoIdx = componentsCss.indexOf("@import './components/32-paseo-nav.css';");
  assert.ok(contextIdx >= 0, '32-context-menu.css import missing');
  assert.ok(paseoIdx > contextIdx, '32-paseo-nav.css must follow 32-context-menu.css');
  const between = componentsCss.slice(contextIdx, paseoIdx);
  assert.equal((between.match(/@import/g) ?? []).length, 1);

  for (const rel of [
    'web/src/components/Rail.tsx',
    'web/src/components/WorkspaceHistoryMenu.tsx',
    'web/src/components/WorkspaceTabBar.tsx',
  ]) {
    assert.doesNotMatch(read(rel), /32-paseo-nav\.css/, `${rel} must not dynamically import 32-paseo-nav.css`);
  }
});

test('04-rail-tree.css sets crisp typography scale, --fw-body/--fw-ui-strong weights, and 11px tabular badge floor', () => {
  const css = read('web/src/styles/components/04-rail-tree.css');
  assert.match(css, /--tree-meta:\s*11\.5px;/);
  assert.match(css, /--tree-title:\s*13px;/);
  assert.match(css, /--tree-host:\s*11\.5px;/);
  assert.match(css, /\.rail \.paseo-workspace__name,\s*\.rail \.ws-rail-card__name\s*\{[^}]*font-weight:\s*var\(--fw-body\);/);
  assert.match(css, /\.rail \.paseo-session-row__title,\s*\.rail \.paseo-search-row__title\s*\{[^}]*font-weight:\s*var\(--fw-body\);/);
  assert.match(css, /\.is-selected[\s\S]*?font-weight:\s*var\(--fw-ui-strong\);/);
  assert.match(css, /font-size:\s*max\(11px,\s*calc\(var\(--tree-meta\)\s*-\s*0\.5px\)\);/);
  assert.match(css, /font-variant-numeric:\s*tabular-nums;/);
});

test('skins.css defines dark warm-paper fix and all 24 light-mode swatch tokens', () => {
  const skinsCss = read('web/src/styles/skins.css');
  const darkRoot = skinsCss.match(/(?:^|\n):root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const lightRoot = skinsCss.match(/html\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.ok(lightRoot, 'skins.css must define light-mode swatch tokens');

  assert.match(darkRoot, /--skin-swatch-warm-paper-1:\s*#1a1714;/i);

  const expectedLight: Record<string, [string, string, string]> = {
    'sovrel-cyan': ['#f6f8fb', '#1f6fd0', '#0891b2'],
    'obsidian-slate': ['#ffffff', '#4f46e5', '#7c3aed'],
    'graphite-mono': ['#ffffff', '#27272a', '#52525b'],
    'warm-paper': ['#faf6ef', '#b45309', '#c26d1f'],
    'nordic-frost': ['#f8fbfd', '#2e6f8c', '#3a86a8'],
    'emerald-forest': ['#eef5f1', '#047857', '#0d9488'],
    'rose-pine': ['#faf4ed', '#a15068', '#d7827e'],
    'tokyo-night': ['#edf1f9', '#3d59a1', '#0f766e'],
  };

  for (const skin of THEME_SKINS) {
    const [s1, s2, s3] = expectedLight[skin.value];
    for (const [idx, color] of [[1, s1], [2, s2], [3, s3]] as const) {
      assert.match(
        lightRoot,
        new RegExp(`--skin-swatch-${skin.value}-${idx}:\\s*${color};`, 'i'),
        `light swatch ${skin.value}-${idx} must be ${color}`,
      );
    }
  }
});

test('SettingsQuickPopover uses crisp 2-tone diagonal swatches, clean active ring, and elevated active seg without raw literals', () => {
  const popoverCss = read('web/src/styles/components/81-settings-quick-popover.css');
  const polishCss = read('web/src/styles/components/86-debox-polish.css');

  for (const skin of THEME_SKINS) {
    assert.match(
      popoverCss,
      new RegExp(
        `linear-gradient\\(135deg,\\s*var\\(--skin-swatch-${skin.value}-1\\)\\s*0%\\s*48%,\\s*var\\(--skin-swatch-${skin.value}-2\\)\\s*52%\\s*100%\\)`,
      ),
    );
  }
  assert.doesNotMatch(popoverCss, /40%,\s*var\(--skin-swatch/);
  assert.doesNotMatch(popoverCss, /swatch-check/);
  assert.doesNotMatch(polishCss, /swatch-check/);
  assert.match(popoverCss, /width:\s*24px;\s*height:\s*24px;/);
  assert.match(popoverCss, /box-shadow:\s*inset 0 0 0 1px var\(--line-strong\);/);
  assert.match(popoverCss, /0 0 0 2px var\(--surface-elevated\),\s*0 0 0 3\.5px var\(--accent\)/);
  assert.match(polishCss, /\.settings-quick-popover__seg\.is-active\s*\{[^}]*background:\s*var\(--surface-raised\);/);
  assert.match(polishCss, /\.settings-quick-popover__seg\.is-active svg\s*\{\s*color:\s*var\(--accent\);\s*\}/);

  for (const rel of [
    'web/src/styles/components/04-rail-tree.css',
    'web/src/styles/components/81-settings-quick-popover.css',
    'web/src/styles/components/86-debox-polish.css',
  ]) {
    const raw = read(rel);
    assert.doesNotMatch(raw, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|backdrop-filter/i, rel);
  }

  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(SettingsQuickPopover, {
      versionLabel: '0.1.77',
      onOpenSettings: () => {},
      onClose: () => {},
    }),
  );
  assert.doesNotMatch(html, /settings-quick-popover__swatch-check/);
  assert.equal((html.match(/data-quick-skin="/g) ?? []).length, 8);

  // Confirm full CSS cascade parses cleanly.
  const bundle = loadCss('theme.css', 'components.css');
  assert.doesNotMatch(bundle.slice(bundle.indexOf('.paseo-tree')), /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
