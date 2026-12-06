import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { checkpoints as enCheckpoints } from '../src/i18n/locales/en-US/checkpoints';
import { checkpoints as zhCheckpoints } from '../src/i18n/locales/zh-CN/checkpoints';
import { api, configureHubClient, createHubClient } from '../src/lib/api';
import type { CheckpointDiffResponse, TurnCheckpointSummary } from '../src/lib/api';

Object.assign(globalThis, { React });

const { CheckpointDrawer, classifyDiffLine, computeTurnOrdinals } = await import(
  '../src/components/CheckpointDrawer'
);

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

const SAMPLE_CHECKPOINTS: TurnCheckpointSummary[] = [
  {
    turnKey: 'pre-restore-1700000000000-a1b2',
    ref: 'refs/sovrel/checkpoints/s1/pre-restore-1700000000000-a1b2',
    commitOid: 'deadbeef1234567890',
    createdAt: 1700000003000,
    label: 'Auto backup before restoring turn-1',
    kind: 'pre-restore',
    filesChanged: 2,
  },
  {
    turnKey: 'turn-2',
    ref: 'refs/sovrel/checkpoints/s1/turn-2',
    commitOid: 'abcdef1234567890',
    createdAt: 1700000002000,
    label: 'Refactor checkpoint drawer',
    kind: 'turn',
    filesChanged: 3,
  },
  {
    turnKey: 'turn-1',
    ref: 'refs/sovrel/checkpoints/s1/turn-1',
    commitOid: '1234567890abcdef',
    createdAt: 1700000001000,
    label: 'Initial prompt',
    kind: 'turn',
    filesChanged: 1,
  },
];

const SAMPLE_DIFF: CheckpointDiffResponse = {
  turnKey: 'turn-2',
  ref: 'refs/sovrel/checkpoints/s1/turn-2',
  commitOid: 'abcdef1234567890',
  compareTo: 'working-tree',
  files: [{ path: 'web/src/app.tsx', status: 'M', additions: 4, deletions: 1 }],
  diff: [
    'diff --git a/web/src/app.tsx b/web/src/app.tsx',
    '@@ -1,2 +1,5 @@',
    '-const oldVal = 1;',
    '+const newVal = 2;',
    ' export default newVal;',
  ].join('\n'),
  truncated: false,
  totalBytes: 120,
  stats: { filesChanged: 1, insertions: 4, deletions: 1 },
};

test('CheckpointDrawer pure helpers classify diff lines and compute turn ordinals accurately', () => {
  assert.equal(classifyDiffLine('@@ -1,3 +1,4 @@'), 'hunk');
  assert.equal(classifyDiffLine('+added line'), 'add');
  assert.equal(classifyDiffLine('+++ b/file.ts'), 'ctx');
  assert.equal(classifyDiffLine('-removed line'), 'del');
  assert.equal(classifyDiffLine('--- a/file.ts'), 'ctx');
  assert.equal(classifyDiffLine(' unchanged'), 'ctx');

  const ordinals = computeTurnOrdinals(SAMPLE_CHECKPOINTS);
  assert.equal(ordinals.get('turn-1'), 1);
  assert.equal(ordinals.get('turn-2'), 2);
  assert.equal(ordinals.has('pre-restore-1700000000000-a1b2'), false);
});

test('CheckpointDrawer renders Codex actions, timeline, diff preview, and explicit confirmation in en-US and zh-CN', () => {
  setLocale('en-US');

  const closed = renderToStaticMarkup(
    createElement(CheckpointDrawer, {
      open: false,
      hostId: 'h1',
      sessionId: 's1',
      cwd: '/repo',
      provider: 'codex',
      onClose: () => {},
    }),
  );
  assert.equal(closed, '');

  const enHtml = renderToStaticMarkup(
    createElement(CheckpointDrawer, {
      open: true,
      hostId: 'h1',
      sessionId: 's1',
      cwd: '/repo',
      provider: 'codex',
      latestTurnId: 'turn-2',
      onClose: () => {},
      initialCheckpoints: SAMPLE_CHECKPOINTS,
      initialExpandedTurnKey: 'turn-2',
      initialDiff: SAMPLE_DIFF,
      initialConfirmTurnKey: 'turn-1',
    }),
  );

  assert.match(enHtml, /data-testid="checkpoint-drawer"/);
  assert.match(enHtml, /role="dialog"[^>]*aria-modal="true"/);
  assert.match(enHtml, /data-codex-action="compact"/);
  assert.match(enHtml, /data-codex-action="revert"/);
  assert.match(enHtml, /Turn #1/);
  assert.match(enHtml, /Turn #2/);
  assert.match(enHtml, /Safety backup/);
  assert.match(enHtml, /data-testid="checkpoint-diff-panel"/);
  assert.match(enHtml, /checkpoint-diff__line--add/);
  assert.match(enHtml, /checkpoint-diff__line--del/);
  assert.match(enHtml, /checkpoint-diff__line--hunk/);
  assert.match(enHtml, /data-testid="checkpoint-restore-confirm"/);
  assert.match(enHtml, /data-confirm-restore="turn-1"/);
  assert.match(enHtml, /pre-restore/);

  // Non-Codex provider hides Codex native action bar
  const agyHtml = renderToStaticMarkup(
    createElement(CheckpointDrawer, {
      open: true,
      hostId: 'h1',
      sessionId: 'agy:conv-1',
      cwd: '/repo',
      provider: 'agy',
      onClose: () => {},
      initialCheckpoints: [],
      initialIsGitRepo: false,
    }),
  );
  assert.doesNotMatch(agyHtml, /data-testid="checkpoint-codex-actions"/);
  assert.match(agyHtml, /not a Git repository/);

  // zh-CN locale coverage
  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(CheckpointDrawer, {
      open: true,
      hostId: 'h1',
      sessionId: 's1',
      cwd: '/repo',
      provider: 'codex',
      onClose: () => {},
      initialCheckpoints: SAMPLE_CHECKPOINTS,
      initialConfirmTurnKey: 'turn-1',
    }),
  );
  assert.match(zhHtml, /轮次快照与回滚/);
  assert.match(zhHtml, /压缩上下文/);
  assert.match(zhHtml, /回退上一轮/);
  assert.match(zhHtml, /确认回滚工作区/);
  assert.match(zhHtml, /安全备份/);
  setLocale('en-US');
});

test('checkpointsApi sends properly encoded paths and explicit confirm:true payloads', async () => {
  const calls: Array<{ url: string; method: string; body: string | null }> = [];
  configureHubClient(
    createHubClient({
      baseUrl: '/api',
      fetcher: async (input, init) => {
        calls.push({
          url: String(input),
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return new Response(JSON.stringify({ ok: true, checkpoints: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    }),
  );

  await api.listTurnCheckpoints('host-1', 'claude:sess 1', '/tmp/my repo');
  await api.diffTurnCheckpoint('host-1', 'claude:sess 1', 'turn-1', {
    cwd: '/tmp/my repo',
    compareTo: 'turn-2',
  });
  await api.restoreTurnCheckpoint('host-1', 'claude:sess 1', 'turn-1', {
    cwd: '/tmp/my repo',
    confirm: true,
  });
  await api.runCodexSessionAction('host-1', 'thread-1', {
    action: 'revert',
    turnId: 'turn-5',
    cwd: '/tmp/my repo',
  });

  assert.equal(
    calls[0]?.url,
    '/api/hosts/host-1/sessions/claude%3Asess%201/checkpoints?cwd=%2Ftmp%2Fmy%20repo',
  );
  assert.equal(calls[0]?.method, 'GET');

  assert.equal(
    calls[1]?.url,
    '/api/hosts/host-1/sessions/claude%3Asess%201/checkpoints/turn-1/diff?cwd=%2Ftmp%2Fmy+repo&compareTo=turn-2',
  );

  assert.equal(
    calls[2]?.url,
    '/api/hosts/host-1/sessions/claude%3Asess%201/checkpoints/turn-1/restore',
  );
  assert.equal(calls[2]?.method, 'POST');
  assert.deepEqual(JSON.parse(calls[2]?.body ?? '{}'), {
    cwd: '/tmp/my repo',
    confirm: true,
  });

  assert.equal(calls[3]?.url, '/api/hosts/host-1/sessions/thread-1/codex-action');
  assert.deepEqual(JSON.parse(calls[3]?.body ?? '{}'), {
    action: 'revert',
    turnId: 'turn-5',
    cwd: '/tmp/my repo',
  });

  // Restore default client
  configureHubClient(createHubClient());
});

test('51-checkpoints.css enforces zero color literals, zero transitions, defined theme vars, and i18n parity', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const raw = fs.readFileSync(path.join(stylesDir, 'components/51-checkpoints.css'), 'utf8');
  const lines = raw.split(/\r?\n/).length;
  assert.ok(lines <= 400, `51-checkpoints.css must stay compact (got ${lines} lines)`);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex color literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');
  assert.equal(/\btransition\s*:/i.test(clean), false, 'no static color transitions');

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter((name) => !definedVars.has(name));
  assert.deepEqual(undefinedVars, [], 'all CSS vars must be defined in theme.css');

  assert.deepEqual(
    Object.keys(enCheckpoints).sort(),
    Object.keys(zhCheckpoints).sort(),
    'en-US and zh-CN checkpoint catalogs must have identical keys',
  );
});
