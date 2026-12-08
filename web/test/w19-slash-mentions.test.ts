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
import { composer as enComposer } from '../src/i18n/locales/en-US/composer';
import { composer as zhComposer } from '../src/i18n/locales/zh-CN/composer';
import {
  ComposerSlashPalette,
  detectSlashTrigger,
  filterSlashCommands,
  isKnownSlashDraft,
} from '../src/components/composer/ComposerSlashPalette';
import {
  areMentionsManagedByPalette,
  buildUnifiedMentionEntries,
  ComposerUnifiedMentionPalette,
  detectMentionTrigger,
} from '../src/components/composer/ComposerUnifiedMentionPalette';
import type { SlashCommandItem } from '../src/lib/api';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcRoot = path.resolve(here, '../src');

const sampleCommands: SlashCommandItem[] = [
  {
    id: 'acp:refactor',
    name: 'refactor',
    label: '/refactor',
    description: 'Run ACP refactor workflow',
    source: 'acp',
    provider: 'agy',
    insertText: '/refactor ',
    argumentHint: '<target>',
  },
  {
    id: 'skill:global:deploy-check',
    name: 'deploy-check',
    label: '/deploy-check',
    description: 'Verify deployment preflight checks',
    source: 'skill',
    provider: 'all',
    insertText: '/deploy-check ',
  },
  {
    id: 'builtin:codex:review',
    name: 'review',
    label: '/review',
    description: 'Review working tree changes',
    source: 'builtin',
    provider: 'codex',
    insertText: '/review ',
  },
  {
    id: 'mcp:codex:github',
    name: 'mcp:github',
    label: '/mcp:github',
    description: 'Use github (stdio · codex)',
    source: 'mcp',
    provider: 'all',
    insertText: '/mcp:github ',
  },
];

test('#206 detectSlashTrigger, filterSlashCommands, and isKnownSlashDraft handle commands & skills cleanly', () => {
  assert.deepEqual(detectSlashTrigger('/rev', 4), { start: 0, end: 4, query: 'rev' });
  assert.deepEqual(detectSlashTrigger('line one\n  /dep', 15), {
    start: 11,
    end: 15,
    query: 'dep',
  });
  assert.equal(detectSlashTrigger('check C:/path/to/file', 21), null);

  const filtered = filterSlashCommands(sampleCommands, 're');
  assert.deepEqual(
    filtered.map((c) => c.name),
    ['refactor', 'review', 'deploy-check'],
  );

  assert.equal(isKnownSlashDraft('/review inspect src', sampleCommands), true);
  assert.equal(isKnownSlashDraft('/deploy-check', sampleCommands), true);
  assert.equal(isKnownSlashDraft('/unknown-raw-cli', sampleCommands), false);
});

test('#206 detectMentionTrigger, areMentionsManagedByPalette, and buildUnifiedMentionEntries unify @ across providers', () => {
  assert.deepEqual(detectMentionTrigger('read @src/', 10), {
    start: 5,
    end: 10,
    query: 'src/',
  });
  assert.equal(detectMentionTrigger('email jane@example.com', 22), null);

  const inserted = new Set(['@src/app.ts']);
  assert.equal(areMentionsManagedByPalette('check @src/app.ts please', inserted), true);
  assert.equal(areMentionsManagedByPalette('run @skill:deploy-check with @mcp:github', new Set()), true);
  assert.equal(areMentionsManagedByPalette('raw @untracked-file', inserted), false);

  const allEntries = buildUnifiedMentionEntries({
    tab: 'all',
    query: '',
    files: [{ path: 'src/app.ts', root: '/repo', name: 'app.ts' }],
    skills: [{ id: 'deploy-check', name: 'deploy-check', description: 'Preflight', source: 'claude', scope: 'global' }],
    mcpServers: [{ name: 'github', source: 'codex', transport: 'stdio', enabled: true }],
    sessions: [
      {
        identityKey: 's1',
        provider: 'codex',
        hostId: 'h1',
        hostName: 'win',
        nativeId: 't1',
        title: 'API audit',
        updatedAt: 1,
      },
    ],
  });
  assert.deepEqual(
    allEntries.map((e) => e.kind),
    ['file', 'skill', 'mcp', 'session'],
  );

  const onlySkills = buildUnifiedMentionEntries({
    tab: 'skills',
    query: 'deploy',
    files: [{ path: 'src/app.ts', root: '/repo', name: 'app.ts' }],
    skills: [{ id: 'deploy-check', name: 'deploy-check', description: 'Preflight', source: 'claude', scope: 'global' }],
    mcpServers: [],
    sessions: [],
  });
  assert.equal(onlySkills.length, 1);
  assert.equal(onlySkills[0]?.kind, 'skill');
});

test('#206 ComposerSlashPalette and ComposerUnifiedMentionPalette render badges & tabs cleanly across locales', () => {
  setLocale('en-US');

  const slashHtml = renderToStaticMarkup(
    createElement(ComposerSlashPalette, {
      items: sampleCommands,
      activeIndex: 0,
      onChoose: () => {},
    }),
  );
  assert.match(slashHtml, /Slash Commands &amp; Skills/);
  assert.match(slashHtml, /composer-palette-badge--acp/);
  assert.match(slashHtml, /composer-palette-badge--skill/);
  assert.match(slashHtml, /\/refactor/);
  assert.match(slashHtml, /&lt;target&gt;/);

  const mentionHtml = renderToStaticMarkup(
    createElement(ComposerUnifiedMentionPalette, {
      tab: 'all',
      items: [
        { kind: 'file', key: 'f1', label: 'app.ts', detail: 'src/app.ts', hit: { path: 'src/app.ts', root: '/r', name: 'app.ts' } },
        { kind: 'mcp', key: 'm1', label: '@mcp:github', detail: 'stdio · codex', server: { name: 'github', source: 'codex', transport: 'stdio', enabled: true } },
      ],
      activeIndex: 0,
      onSelectTab: () => {},
      onChoose: () => {},
    }),
  );
  assert.match(mentionHtml, /Unified @ Mentions/);
  assert.match(mentionHtml, /role="tablist"/);
  assert.match(mentionHtml, /@mcp:github/);
  assert.match(mentionHtml, /src\/app\.ts/);
});

test('#206 slash-mention CSS uses semantic tokens, i18n catalogs match, and Composer stays <= 650 lines', () => {
  const css = fs.readFileSync(
    path.join(srcRoot, 'styles/components/66-w19-slash-mentions.css'),
    'utf8',
  );
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(css, /\brgba?\s*\(|\bhsla?\s*\(/i);

  const keys = [
    'composer.slashPalette.title',
    'composer.slashPalette.empty',
    'composer.slashPalette.source.builtin',
    'composer.slashPalette.source.acp',
    'composer.slashPalette.source.skill',
    'composer.slashPalette.source.mcp',
    'composer.mentionPalette.title',
    'composer.mentionPalette.tab.all',
    'composer.mentionPalette.tab.files',
    'composer.mentionPalette.tab.skills',
    'composer.mentionPalette.tab.mcp',
    'composer.mentionPalette.tab.sessions',
    'composer.mentionPalette.empty',
  ] as const;
  for (const key of keys) {
    assert.ok(key in enComposer, `Missing en-US key ${key}`);
    assert.ok(key in zhComposer, `Missing zh-CN key ${key}`);
  }

  const composerLines = fs
    .readFileSync(path.join(srcRoot, 'components/Composer.tsx'), 'utf8')
    .split(/\r?\n/).length;
  assert.ok(composerLines <= 650, `Composer.tsx must stay <= 650 lines (got ${composerLines})`);
});
