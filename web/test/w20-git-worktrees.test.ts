import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { setLocale } from '../src/i18n/store';
import { SETTINGS_GROUPS, isSettingsGroupId } from '../src/views/settings/groups';

Object.assign(globalThis, { React });
const { GitWorktreesPanel } = await import('../src/views/settings/GitWorktreesPanel');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

test('Settings groups include git-worktrees group cleanly', () => {
  assert.equal(isSettingsGroupId('git-worktrees'), true);
  assert.ok(SETTINGS_GROUPS.some((g) => g.id === 'git-worktrees'));
});

test('GitWorktreesPanel renders preferences form and worktrees lifecycle list bilingually', () => {
  setLocale('en-US');
  const htmlEn = renderToStaticMarkup(
    createElement(GitWorktreesPanel, {
      hosts: [{ id: 'h1', name: 'gpu-ssh', kind: 'ssh', enabled: true }],
      logicalProjects: [],
      autoLoad: false,
      initialSettings: {
        branchPrefix: 'sovrel/',
        worktreeBaseDir: '/tmp/wt',
        defaultBaseBranch: 'main',
        autoFetchOnOpen: true,
        autoPruneMerged: false,
        postCreateHook: 'npm ci',
      },
      initialWorktrees: [
        {
          path: '/srv/app',
          head: '1234567890abcdef',
          branch: 'main',
          dirty: false,
          bare: false,
          detached: false,
          locked: false,
          lockReason: null,
          prunable: false,
          pruneReason: null,
          isMain: true,
        },
        {
          path: '/srv/app-wt/feat-a',
          head: 'fedcba0987654321',
          branch: 'sovrel/feat-a',
          dirty: true,
          bare: false,
          detached: false,
          locked: true,
          lockReason: 'busy',
          prunable: true,
          pruneReason: 'missing',
          isMain: false,
        },
        {
          path: '/srv/app-wt/detached',
          head: 'abcdefabcdefabcd',
          branch: null,
          dirty: null,
          bare: false,
          detached: true,
          locked: false,
          lockReason: null,
          prunable: false,
          pruneReason: null,
          isMain: false,
        },
      ],
    }),
  );

  assert.match(htmlEn, /data-settings-section="git-preferences"/);
  assert.match(htmlEn, /data-settings-section="worktrees-manager"/);
  assert.match(htmlEn, /sovrel\/feat-a/);
  assert.match(htmlEn, /data-worktree-branch="sovrel\/feat-a"/);
  assert.match(htmlEn, /data-worktree-dirty="dirty"/);
  assert.match(htmlEn, /Uncommitted changes/);
  assert.match(htmlEn, /data-worktree-branch="detached"/);
  assert.match(htmlEn, /data-worktree-dirty="unknown"/);
  assert.match(htmlEn, /Status unavailable/);
  assert.match(htmlEn, /Force remove/);

  setLocale('zh-CN');
  const htmlZh = renderToStaticMarkup(
    createElement(GitWorktreesPanel, {
      hosts: [{ id: 'h1', name: 'local', kind: 'local', enabled: true }],
      logicalProjects: [],
      autoLoad: false,
      initialWorktrees: [],
    }),
  );
  assert.match(htmlZh, /默认分支前缀/);
  assert.match(htmlZh, /Worktree 生命周期管理/);
});

test('68-w20-git-worktrees.css obeys CSS token, zero-literal, and line-budget rules', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]),
  );

  const cssPath = path.join(stylesDir, 'components/68-w20-git-worktrees.css');
  const raw = fs.readFileSync(cssPath, 'utf8');
  assert.ok(raw.split(/\r?\n/).length <= 800);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');

  for (const m of clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    assert.ok(definedVars.has(m[1]!), `Undefined CSS var: ${m[1]}`);
  }
});
