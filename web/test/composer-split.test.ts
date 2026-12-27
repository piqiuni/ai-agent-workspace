import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale } from '../src/i18n/store';
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import { Composer } from '../src/components/Composer';
import { ComposerModelEffortPopover } from '../src/components/ComposerModelEffortPopover';
import {
  DEFAULT_VOICE_SETTINGS,
  resetVoiceSettingsStoreForTest,
  setVoiceSettingsStore,
} from '../src/lib/voiceSettingsStore';
import { ComposerMenus, type ComposerMenusHandle } from '../src/components/composer/ComposerMenus';
import {
  ComposerCitationsList,
  ComposerPickers,
  type ComposerPickersState,
} from '../src/components/composer/ComposerPickers';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

test('Composer.tsx is split under 650 lines and all extracted modules stay <= 800 lines', () => {
  const composerLines = fs
    .readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8')
    .split(/\r?\n/).length;
  assert.ok(
    composerLines <= 650,
    `Composer.tsx must be <= 650 lines after split (got ${composerLines})`,
  );
  assert.ok(composerLines <= 800, `Composer.tsx must be <= 800 lines (got ${composerLines})`);

  const extractedFiles = [
    'components/composer/ComposerPickers.tsx',
    'components/composer/ComposerMenus.tsx',
    'components/composer/ComposerVoicePtt.tsx',
    'lib/voicePtt.ts',
    'styles/components/36-voice-ptt.css',
  ];
  for (const rel of extractedFiles) {
    const fullPath = path.join(srcRoot, rel);
    assert.equal(fs.existsSync(fullPath), true, `${rel} must exist`);
    const count = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/).length;
    assert.ok(count <= 800, `${rel} must remain <= 800 lines (got ${count})`);
  }
});

test('Composer keeps its public props, DOM selectors, and Codex vs AGY toolbars intact', () => {
  setLocale('en-US');
  resetVoiceSettingsStoreForTest();

  const noSessionHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: null,
      sessionId: null,
      running: false,
      activeTurnId: null,
    }),
  );
  assert.match(noSessionHtml, /class="composer-zone"/);
  assert.match(noSessionHtml, /class="composer-input"/);
  assert.match(noSessionHtml, /Select a session to write/);
  assert.doesNotMatch(noSessionHtml, /composer-voice-trigger/);

  const codexHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-1',
      sessionId: 'sess-1',
      running: false,
      activeTurnId: null,
      sessionModel: 'gpt-5.4',
      sessionEffort: 'high',
      cwd: '/workspace/demo',
      provider: 'codex',
    }),
  );
  assert.match(codexHtml, /data-active-provider="codex"/);
  assert.match(codexHtml, /composer-options.*composer-chip--model-effort.*composer-chip--permission.*composer-utilities.*composer-actions/);
  assert.match(codexHtml, /Codex/);
  assert.match(codexHtml, /aria-controls="composer-menu-permission"/);
  assert.match(codexHtml, /aria-controls="composer-menu-model-effort"/);
  assert.match(codexHtml, /composer-chip--model-effort/);
  assert.match(codexHtml, /aria-controls="composer-mention-picker"/);
  assert.doesNotMatch(codexHtml, /composer-voice-trigger/);
  assert.match(codexHtml, /Send message/);

  const agyRunningHtml = renderToStaticMarkup(
    createElement(Composer, {
      hostId: 'host-1',
      sessionId: 'sess-2',
      running: true,
      activeTurnId: 'turn-1',
      provider: 'agy',
      agyConversationId: 'conv-1',
    }),
  );
  assert.match(agyRunningHtml, /AGY/);
  assert.doesNotMatch(agyRunningHtml, /composer-menu-permission/);
  assert.match(agyRunningHtml, /aria-controls="composer-menu-agy-mode"/);
  assert.match(agyRunningHtml, /aria-controls="composer-menu-model-effort"/);
  assert.match(agyRunningHtml, /composer-chip--model-effort/);
  assert.doesNotMatch(agyRunningHtml, /composer-voice-trigger/);
  assert.match(agyRunningHtml, /Wait for the current turn/);

  try {
    setVoiceSettingsStore({ ...DEFAULT_VOICE_SETTINGS, enabled: true });
    const codexVoiceHtml = renderToStaticMarkup(
      createElement(Composer, {
        hostId: 'host-1',
        sessionId: 'sess-1',
        running: false,
        activeTurnId: null,
        sessionModel: 'gpt-5.4',
        sessionEffort: 'high',
        cwd: '/workspace/demo',
        provider: 'codex',
      }),
    );
    assert.match(codexVoiceHtml, /composer-voice-trigger/);

    const agyVoiceHtml = renderToStaticMarkup(
      createElement(Composer, {
        hostId: 'host-1',
        sessionId: 'sess-2',
        running: true,
        activeTurnId: 'turn-1',
        provider: 'agy',
        agyConversationId: 'conv-1',
      }),
    );
    assert.match(agyVoiceHtml, /composer-voice-trigger/);
  } finally {
    resetVoiceSettingsStoreForTest();
  }
});

test('grouped model picker selects only the active provider when model IDs overlap', () => {
  const model = {
    id: 'shared-route', displayName: 'Shared model', isDefault: false,
    description: null, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium'],
  };
  const html = renderToStaticMarkup(createElement(ComposerModelEffortPopover, {
    open: true, models: [model], activeProvider: 'agy',
    providerGroups: [
      { provider: 'codex', label: 'Codex', enabled: true, models: [model] },
      { provider: 'agy', label: 'AGY', enabled: true, models: [model] },
    ],
    modelOverride: model.id, effortOverride: '', effortOptions: ['medium'],
    onSelectModel() {}, onResetModel() {}, onChangeEffort() {}, onResetEffort() {}, onClose() {},
  }));
  assert.match(html, /aria-selected="false"[^>]*data-cli-preview="codex"/);
  assert.match(html, /aria-selected="true"[^>]*data-cli-preview="agy"/);
  assert.match(html, /aria-selected="true"[^>]*data-model-option="shared-route"[^>]*data-model-provider="agy"/);
  assert.match(html, /class="composer-model-effort__item-name">Shared model</);
});

test('extracted ComposerMenus and ComposerPickers preserve exact popup IDs and classes', () => {
  setLocale('en-US');

  const baseMenus: ComposerMenusHandle = {
    isAgy: false,
    permission: 'workspace',
    agyMode: '',
    models: [
      { id: 'gpt-5.4', displayName: 'GPT-5.4', description: 'Flagship model' },
    ],
    modelOverride: 'gpt-5.4',
    effortOverride: 'high',
    menu: 'permission',
    displayModel: 'GPT-5.4',
    displayEffort: 'high',
    permissionLabel: 'Workspace write',
    agyModeLabel: 'Default mode',
    effortOptions: ['low', 'medium', 'high'],
    setPermission: () => {},
    setAgyMode: () => {},
    setModelOverride: () => {},
    setEffortOverride: () => {},
    setMenu: () => {},
    toggleMenu: () => {},
    selectPermission: () => {},
    selectAgyMode: () => {},
    selectModel: () => {},
    resetModel: () => {},
    selectEffort: () => {},
    resetEffort: () => {},
    closeMenu: () => {},
  };

  const permHtml = renderToStaticMarkup(
    createElement(ComposerMenus, { menus: { ...baseMenus, menu: 'permission' } }),
  );
  assert.match(permHtml, /id="composer-menu-permission"/);
  assert.match(permHtml, /composer-menu-item is-active/);

  const modelHtml = renderToStaticMarkup(
    createElement(ComposerMenus, {
      menus: { ...baseMenus, menu: 'model' },
      sessionModel: 'gpt-5.3',
    }),
  );
  assert.match(modelHtml, /id="composer-menu-model"/);
  assert.match(modelHtml, /GPT-5\.4/);
  assert.match(modelHtml, /Use session model/);

  const effortHtml = renderToStaticMarkup(
    createElement(ComposerMenus, {
      menus: { ...baseMenus, menu: 'effort' },
      sessionEffort: 'medium',
    }),
  );
  assert.match(effortHtml, /id="composer-menu-effort"/);
  assert.match(effortHtml, /Reasoning effort/);

  const pickerState: ComposerPickersState = {
    picker: { kind: 'files', start: 0, end: 4, query: 'app' },
    pickerIndex: 0,
    fileHits: [{ root: '/repo', path: 'src/App.tsx', name: 'App.tsx' }],
    filesLoading: false,
    citations: [],
    mentionOpen: true,
    mentionQuery: 'plan',
    mentionHits: [
      {
        identityKey: 'conversation:v1:1',
        provider: 'codex',
        hostId: 'h1',
        hostName: 'Dev',
        nativeId: 't1',
        title: 'Release plan',
        updatedAt: 1,
        archived: false,
      },
    ],
    mentionLoading: false,
    mentionError: '',
    mentionBusyKey: '',
    mentionInputRef: { current: null },
    hasOpenPicker: true,
    setMentionQuery: () => {},
    syncPicker: () => {},
    chooseFile: () => {},
    toggleMentionPicker: () => {},
    addCitation: async () => {},
    removeCitation: () => {},
    handleTextareaKeyDown: () => false,
    closePickers: () => {},
    resetPickers: () => {},
    clearFilePicker: () => {},
  };

  const pickersHtml = renderToStaticMarkup(
    createElement(ComposerPickers, { pickers: pickerState, cwd: '/repo' }),
  );
  assert.match(pickersHtml, /class="composer-picker"/);
  assert.match(pickersHtml, /composer-picker-item is-active/);
  assert.match(pickersHtml, /src\/App\.tsx/);
  assert.match(pickersHtml, /id="composer-mention-picker"/);
  assert.match(pickersHtml, /Release plan/);

  const emptyCitationsHtml = renderToStaticMarkup(
    createElement(ComposerCitationsList, { citations: [], onRemove: () => {} }),
  );
  assert.equal(emptyCitationsHtml, '');
});

test('zh-CN and en-US composer catalogs keep exact key parity including composer.voice.*', () => {
  const zhKeys = Object.keys(zhComposer).sort();
  const enKeys = Object.keys(enComposer).sort();
  assert.deepEqual(zhKeys, enKeys);
  const voiceKeys = zhKeys.filter((key) => key.startsWith('composer.voice.'));
  assert.ok(voiceKeys.length >= 10, 'composer.voice.* keys must be populated');
});
