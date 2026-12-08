import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { setLocale } from '../src/i18n/store';
import { DEFAULT_VOICE_SETTINGS } from '../src/lib/voiceSettingsStore';
import { createInitialVoicePttState } from '../src/lib/voicePtt';

Object.assign(globalThis, { React });
const { VoiceSettingsPanel } = await import('../src/views/settings/VoiceSettingsPanel');
const { ComposerVoiceTrigger, ComposerVoiceBanner } = await import(
  '../src/components/composer/ComposerVoicePtt'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('Voice settings default OFF and hide opt-in voice controls when visible=false', () => {
  assert.equal(DEFAULT_VOICE_SETTINGS.enabled, false);
  const triggerHidden = renderToStaticMarkup(
    createElement(ComposerVoiceTrigger, {
      state: createInitialVoicePttState(true),
      disabled: false,
      visible: false,
      onStart: () => true,
      onStop: () => {},
      onAbort: () => {},
    }),
  );
  assert.equal(triggerHidden, '');

  const bannerHidden = renderToStaticMarkup(
    createElement(ComposerVoiceBanner, {
      state: createInitialVoicePttState(true),
      visible: false,
      onAbort: () => {},
      onDismissError: () => {},
    }),
  );
  assert.equal(bannerHidden, '');
});

test('VoiceSettingsPanel renders opt-in toggle OFF by default, API/CLI fields, and no-download note', () => {
  setLocale('en-US');
  const htmlEn = renderToStaticMarkup(
    createElement(VoiceSettingsPanel, {
      autoLoad: false,
      initialSettings: DEFAULT_VOICE_SETTINGS,
    }),
  );
  assert.match(htmlEn, /data-settings-section="voice-input"/);
  assert.match(htmlEn, /aria-pressed="false"[^>]*data-voice-optin-toggle="true"/);
  assert.match(htmlEn, /never downloads local models automatically/i);
  assert.match(htmlEn, /api\.openai\.com\/v1/);

  setLocale('zh-CN');
  const htmlCli = renderToStaticMarkup(
    createElement(VoiceSettingsPanel, {
      autoLoad: false,
      initialSettings: {
        ...DEFAULT_VOICE_SETTINGS,
        enabled: true,
        backend: 'local-cli',
        localCliPath: '/usr/local/bin/whisper-cli',
      },
      initialProbe: {
        detectedCliPath: '/usr/local/bin/whisper-cli',
        availableBinaries: ['/usr/local/bin/whisper-cli'],
        modelExists: true,
        modelPath: '/models/ggml-base.bin',
        canRunOffline: true,
        autoDownloadDisabled: true,
      },
    }),
  );
  assert.match(htmlCli, /aria-pressed="true"/);
  assert.match(htmlCli, /data-voice-probe-btn="true"/);
  assert.match(htmlCli, /\/usr\/local\/bin\/whisper-cli/);
  assert.match(htmlCli, /本机存在/);
});

test('Composer.tsx stays <= 640 lines and 70-w20-voice-settings.css obeys CSS token rules', () => {
  const composerSrc = fs.readFileSync(
    path.resolve(here, '../src/components/Composer.tsx'),
    'utf8',
  );
  const composerLines = composerSrc.split(/\r?\n/).length;
  assert.ok(composerLines <= 640, `Composer.tsx must stay <= 640 lines (got ${composerLines})`);

  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  const cssPath = path.join(stylesDir, 'components/70-w20-voice-settings.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');

  for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    assert.ok(definedVars.has(m[1]!), `Undefined CSS var: ${m[1]}`);
  }
});
