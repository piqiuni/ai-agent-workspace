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
import type { ModelInfo, ProviderCapabilityDescriptor } from '../src/lib/api';
import {
  BUILT_IN_CLI_MODELS,
  formatEffortPillLabel,
  modelsForProvider,
  resolveConcreteModel,
} from '../src/lib/cliModelCatalog';
import { nativeTerminalHandoff } from '../src/lib/providerCapability';
import {
  buildUnifiedMentionEntries,
  ComposerUnifiedMentionPalette,
  MENTION_TABS,
} from '../src/components/composer/ComposerUnifiedMentionPalette';
import {
  buildComposerMessageContext,
  ComposerMentionChipBar,
  stripMentionTokenFromText,
  truncateChipTitle,
} from '../src/components/composer/ComposerMentionChipBar';
import { ComposerInputHandoff } from '../src/components/ComposerInputHandoff';
import { resolveCliModelCatalog } from '../src/views/recap/recapCliModels';

const here = path.dirname(fileURLToPath(import.meta.url));
const webSrc = path.resolve(here, '../src');

function capDescriptor(overrides: Partial<ProviderCapabilityDescriptor> = {}): ProviderCapabilityDescriptor {
  return {
    provider: 'codex',
    availability: 'available',
    adapterMode: 'native-structured',
    version: null,
    capabilities: {
      discover: 'supported',
      read: 'supported',
      stream: 'supported',
      send: 'supported',
      interrupt: 'supported',
      imageInput: 'supported',
      approval: 'supported',
      fork: 'supported',
      slash: 'unsupported',
      mention: 'supported',
      terminal: 'supported',
      ...overrides.capabilities,
    },
    nativeInput: { slash: 'native-pty', mention: 'native-pty', ...overrides.nativeInput },
    probe: null,
    ...overrides,
  };
}

test('structured composers do not trigger terminal handoff wall for @ mentions', () => {
  const codex = capDescriptor({ provider: 'codex', capabilities: { ...capDescriptor().capabilities, mention: 'unsupported' } });
  assert.equal(nativeTerminalHandoff(codex, 'check @src/app.ts').visible, false);
  assert.equal(nativeTerminalHandoff(codex, '/review').visible, true);

  const agy = capDescriptor({
    provider: 'agy',
    adapterMode: 'acp',
    capabilities: { ...capDescriptor().capabilities, slash: 'supported', mention: 'supported' },
    nativeInput: { slash: 'native-transcript', mention: 'unsupported' },
  });
  assert.equal(nativeTerminalHandoff(agy, 'inspect @src/').visible, false);
  assert.equal(nativeTerminalHandoff(agy, '/review').visible, false);

  const html = renderToStaticMarkup(
    createElement(ComposerInputHandoff, {
      descriptor: codex,
      draft: 'review @src/index.ts please',
      providerLabel: 'Codex',
      onOpenTerminal: () => {},
    }),
  );
  assert.equal(html, '');
});

test('ComposerUnifiedMentionPalette puts primary tabs first and renders folders with trailing /', () => {
  setLocale('zh-CN');
  assert.deepEqual(
    MENTION_TABS.slice(0, 4).map((t) => t.id),
    ['all', 'files', 'folders', 'sessions'],
  );

  const items = buildUnifiedMentionEntries({
    tab: 'all',
    query: '',
    files: [
      { path: 'src/app.ts', root: '/repo', name: 'app.ts', kind: 'file' },
      { path: 'src/components', root: '/repo', name: 'components', kind: 'dir' },
    ],
    skills: [],
    mcpServers: [],
    sessions: [],
  });
  assert.deepEqual(items.map((i) => i.kind), ['file', 'folder']);
  assert.equal(items[1]?.label, 'components/');

  const html = renderToStaticMarkup(
    createElement(ComposerUnifiedMentionPalette, {
      tab: 'all',
      items,
      activeIndex: 0,
      showSearch: true,
      searchQuery: '',
      onSearchChange: () => {},
      onSelectTab: () => {},
      onChoose: () => {},
    }),
  );
  assert.match(html, /全部/);
  assert.match(html, /文件/);
  assert.match(html, /文件夹/);
  assert.match(html, /会话/);
  assert.match(html, /data-mention-kind="folder"/);
  assert.match(html, /components\//);
  assert.match(html, /搜索文件、文件夹或会话/);
});

test('ComposerMentionChipBar renders compact abbreviated chips for sessions, files, and folders', () => {
  setLocale('zh-CN');
  assert.equal(truncateChipTitle('A very long conversation title exceeding limit', 19), 'A very long convers…');
  assert.equal(stripMentionTokenFromText('check @src/app.ts now', 6, 17), 'check now');

  const ctx = buildComposerMessageContext({
    citationSnapshotIds: ['snap-1'],
    workspaceMentions: [{ path: 'src/app.ts', kind: 'file', name: 'app.ts' }],
  });
  assert.deepEqual(ctx, {
    citationSnapshotIds: ['snap-1'],
    workspaceMentions: [{ path: 'src/app.ts', kind: 'file' }],
  });

  const html = renderToStaticMarkup(
    createElement(ComposerMentionChipBar, {
      workspaceMentions: [
        { path: 'src/components/Button.tsx', kind: 'file', name: 'Button.tsx' },
        { path: 'src/components', kind: 'dir', name: 'components' },
      ],
      citations: [
        {
          identityKey: 'conv-1',
          hostName: 'DevBox',
          citation: {
            snapshotId: 'snap-1',
            readOnly: true,
            snapshotState: 'frozen',
            capturedAt: 10,
            frozenAt: 10,
            identity: { providerId: 'agy', providerInstanceId: null, hostId: 'h1', nativeId: 'n1' },
            identityKey: 'conv-1',
            source: { providerId: 'agy', hostId: 'h1', nativeId: 'n1', href: '/h1/n1' },
            summary: {
              title: 'This conversation title is definitely way longer than nineteen characters',
              preview: 'preview line',
              workspaceId: null,
              updatedAt: 10,
              status: 'idle',
            },
            turns: [],
            items: [],
            text: 'hello',
            truncated: false,
            omittedItemIds: [],
          },
        },
      ],
    }),
  );
  assert.match(html, /data-testid="composer-mention-chip-bar"/);
  assert.match(html, /data-mention-chip-kind="file"/);
  assert.match(html, /Button\.tsx/);
  assert.match(html, /data-mention-chip-kind="folder"/);
  assert.match(html, /components\//);
  assert.match(html, /data-mention-chip-kind="session"/);
  assert.match(html, /This conversation t…/);
  assert.match(html, /· AGY/);
});

test('BUILT_IN_CLI_MODELS.agy contains all 23 real models and prefers live modelsByProvider', () => {
  const ids = new Set(BUILT_IN_CLI_MODELS.agy.map((m) => m.id));
  for (const required of [
    'gemini-4-neon-high',
    'gemini-4-neon-xhigh',
    'gemini-4-neon-medium',
    'gemini-4-neon-low',
    'gemini-4-carbon-high',
    'gemini-4-carbon-medium',
    'gemini-4-carbon-low',
    'gemini-helium-high',
    'gemini-helium-xhigh',
    'gemini-helium-medium',
    'gemini-helium-low',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-low',
    'gemini-pro-orchestrator-neon',
    'gemini-pro-orchestrator',
    'claude-opus-5-5-high',
    'claude-opus-5-5-medium',
    'claude-opus-5-5-low',
    'claude-sonnet-5-5-high',
    'claude-sonnet-5-5-medium',
    'claude-sonnet-5-5-low',
    'claude-sonnet-4-6',
  ]) {
    assert.ok(ids.has(required), `Missing AGY model ${required}`);
  }
  assert.equal(resolveConcreteModel({ provider: 'agy' }).id, 'claude-sonnet-4-6');
  assert.equal(formatEffortPillLabel('none'), 'None');

  const liveAgy: ModelInfo[] = [
    {
      id: 'gemini-4-neon-xhigh',
      displayName: 'Gemini Neon Live (XHigh)',
      description: null,
      isDefault: true,
      defaultReasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    },
  ];
  const resolved = modelsForProvider('agy', [], { agy: liveAgy });
  assert.equal(resolved[0]?.id, 'gemini-4-neon-xhigh');
  assert.equal(resolved[0]?.displayName, 'Gemini Neon Live (XHigh)');

  const recap = resolveCliModelCatalog('agy', { modelsByProvider: { agy: liveAgy } });
  assert.equal(recap.options[0]?.source, 'detected');
  assert.equal(recap.options[0]?.id, 'gemini-4-neon-xhigh');
});

test('Track 3 CSS guardrails, i18n parity, and Composer line budget hold', () => {
  for (const rel of [
    'styles/components/20-composer-picker.css',
    'styles/components/52-handoff-composer.css',
  ]) {
    const css = fs.readFileSync(path.join(webSrc, rel), 'utf8');
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${rel} contains hex color`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, `${rel} contains rgb/hsl`);
    assert.equal(/backdrop-filter/i.test(css), false, `${rel} contains backdrop-filter`);
    assert.equal(/\/\*[^*]*#\d+/.test(css), false, `${rel} contains #issue comment`);
  }
  assert.deepEqual(Object.keys(zhComposer).sort(), Object.keys(enComposer).sort());
  const composerLines = fs.readFileSync(path.join(webSrc, 'components/Composer.tsx'), 'utf8').split(/\r?\n/).length;
  assert.ok(composerLines <= 650, `Composer.tsx must be <= 650 lines (got ${composerLines})`);
});
