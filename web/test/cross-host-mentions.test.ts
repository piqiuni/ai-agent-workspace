import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

import { setLocale, tNow } from '../src/i18n/store';
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import { mentionChipView, mentionProviderLabel, mentionSendError } from '../src/lib/mentions';
import {
  buildUnifiedMentionEntries,
  ComposerUnifiedMentionPalette,
} from '../src/components/composer/ComposerUnifiedMentionPalette';
import {
  ComposerCitationsList,
  ComposerPickers,
  type ComposerPickersState,
} from '../src/components/composer/ComposerPickers';
import type { MentionCitation, MentionHit } from '../src/lib/api';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

const sampleHits: MentionHit[] = [
  {
    id: 'codex-1',
    title: 'Fix login race',
    provider: 'codex',
    hostId: 'h-win',
    hostName: 'Win-Workstation',
    nativeId: 't-1',
    identityKey: 'k-codex',
    workspaceId: null,
    logicalProjectId: null,
    cwd: '/repo',
    status: 'idle',
    updatedAt: 3,
    archived: false,
  },
  {
    id: 'agy:ag-1',
    title: 'UI refactor plan',
    provider: 'agy',
    hostId: 'h-linux',
    hostName: 'GPU-Box',
    nativeId: 'ag-1',
    identityKey: 'k-agy',
    workspaceId: null,
    logicalProjectId: null,
    cwd: '/repo',
    status: 'idle',
    updatedAt: 2,
    archived: false,
  },
  {
    id: 'paseo:p-1',
    title: 'Mirror thread',
    provider: 'paseo',
    hostId: 'h-local',
    hostName: 'Local-Dev',
    nativeId: 'paseo:p-1',
    identityKey: 'k-paseo',
    workspaceId: null,
    logicalProjectId: null,
    cwd: '/repo',
    status: 'idle',
    updatedAt: 1,
    archived: false,
  },
  {
    id: 'direct-model:dm-1',
    title: 'Quarterly notes',
    provider: 'direct-model',
    hostId: 'gateway',
    hostName: 'Gateway',
    nativeId: 'dm-1',
    identityKey: 'k-dm',
    workspaceId: null,
    logicalProjectId: null,
    cwd: null,
    status: 'idle',
    updatedAt: 4,
    archived: false,
  },
];

const sampleCitation: MentionCitation = {
  snapshotId: 'snap-1',
  readOnly: true,
  snapshotState: 'frozen',
  capturedAt: 1_766_653_200_000,
  frozenAt: 1_766_653_210_000,
  identity: {
    providerId: 'direct-model',
    hostId: 'gateway',
    nativeId: 'dm-1',
  },
  identityKey: 'k-dm',
  source: {
    providerId: 'direct-model',
    hostId: 'gateway',
    hostName: 'Gateway',
    nativeId: 'dm-1',
    href: '/api/model-gateway/chats/dm-1',
  },
  summary: {
    title: 'Quarterly notes',
    preview: 'Quota resets on Tuesday',
    workspaceId: null,
    updatedAt: 1_766_653_200_000,
    status: 'idle',
  },
  turns: [],
  items: [{ turnId: 't1', itemId: 'i1', type: 'agentMessage', text: 'Quota resets on Tuesday' }],
  text: 'Assistant: Quota resets on Tuesday',
  truncated: false,
  omittedItemIds: [],
};

test('#571 Composer removes AGY citation block and forwards citation context on sendMessage/agySend', () => {
  const composerSrc = fs.readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8');
  assert.doesNotMatch(composerSrc, /mentionSendError\([^,]+,\s*!isAgy/);
  assert.match(composerSrc, /mentionSendError\(pickers\.citations\.length,\s*true,\s*t\)/);
  assert.match(composerSrc, /buildComposerMessageContext\(\{[\s\S]*citationSnapshotIds:\s*message\.citationSnapshotIds/);

  const sessionsApiSrc = fs.readFileSync(path.join(srcRoot, 'lib/api/sessions.ts'), 'utf8');
  assert.match(sessionsApiSrc, /if \(options\?\.context\) payload\.context = options\.context/);
  assert.match(sessionsApiSrc, /input\.context \? \{ context: input\.context \} : \{\}/);
  assert.equal(mentionSendError(2, true), null);

  const composerLines = composerSrc.split(/\r?\n/).length;
  assert.ok(composerLines <= 650, `Composer.tsx must stay <= 650 lines (got ${composerLines})`);
});

test('#571 mentionProviderLabel, filtering, and Host+Provider badges work across all providers and locales', () => {
  setLocale('en-US');
  assert.equal(mentionProviderLabel('codex', tNow), 'Codex');
  assert.equal(mentionProviderLabel('claude-code', tNow), 'Claude Code');
  assert.equal(mentionProviderLabel('agy', tNow), 'AGY');
  assert.equal(mentionProviderLabel('paseo', tNow), 'Paseo');
  assert.equal(mentionProviderLabel('direct-model', tNow), 'Direct Model');

  const byHost = buildUnifiedMentionEntries({
    tab: 'sessions',
    query: 'gpu-box',
    files: [],
    skills: [],
    mcpServers: [],
    sessions: sampleHits,
    t: tNow,
  });
  assert.deepEqual(
    byHost.map((e) => e.label),
    ['UI refactor plan'],
  );

  const byProviderLabel = buildUnifiedMentionEntries({
    tab: 'sessions',
    query: 'direct model',
    files: [],
    skills: [],
    mcpServers: [],
    sessions: sampleHits,
    t: tNow,
  });
  assert.deepEqual(
    byProviderLabel.map((e) => e.label),
    ['Quarterly notes'],
  );

  const paletteHtml = renderToStaticMarkup(
    createElement(ComposerUnifiedMentionPalette, {
      tab: 'sessions',
      items: buildUnifiedMentionEntries({
        tab: 'sessions',
        query: '',
        files: [],
        skills: [],
        mcpServers: [],
        sessions: sampleHits,
        t: tNow,
      }),
      activeIndex: 0,
      onSelectTab: () => {},
      onChoose: () => {},
    }),
  );
  assert.match(paletteHtml, /data-provider="paseo"/);
  assert.match(paletteHtml, /data-provider="direct-model"/);
  assert.match(paletteHtml, /Win-Workstation/);
  assert.match(paletteHtml, /GPU-Box/);
  assert.match(paletteHtml, /Gateway/);

  const fakePickers: ComposerPickersState = {
    picker: null,
    pickerIndex: 0,
    fileHits: [],
    filesLoading: false,
    citations: [],
    mentionOpen: true,
    mentionQuery: '',
    mentionHits: sampleHits,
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
    restoreCitations: () => {},
    clearFilePicker: () => {},
  };
  const pickerHtml = renderToStaticMarkup(createElement(ComposerPickers, { pickers: fakePickers }));
  assert.match(pickerHtml, /Search files, folders, or conversations/);
  assert.match(pickerHtml, /composer-palette-badge/);
  assert.match(pickerHtml, /Direct Model/);
  assert.match(pickerHtml, /Paseo/);

  setLocale('zh-CN');
  assert.equal(mentionProviderLabel('direct-model', tNow), '直连模型');
  const chip = mentionChipView(sampleCitation, null, tNow);
  assert.equal(chip.source, '直连模型 · Gateway');
  assert.equal(chip.snapshot, '冻结快照');

  const chipHtml = renderToStaticMarkup(
    createElement(ComposerCitationsList, {
      citations: [{ identityKey: sampleCitation.identityKey, hostName: null, citation: sampleCitation }],
      onRemove: () => {},
    }),
  );
  assert.match(chipHtml, /直连模型 · Gateway/);
  assert.match(chipHtml, /冻结快照/);

  const zhPickerHtml = renderToStaticMarkup(createElement(ComposerPickers, { pickers: fakePickers }));
  assert.match(zhPickerHtml, /搜索文件、文件夹或会话/);

  // Parity check for added keys.
  for (const key of [
    'composer.picker.searchConversationsHint',
    'composer.mentionPalette.provider.directModel',
  ] as const) {
    assert.ok(key in enComposer, `Missing en-US key ${key}`);
    assert.ok(key in zhComposer, `Missing zh-CN key ${key}`);
  }
});
