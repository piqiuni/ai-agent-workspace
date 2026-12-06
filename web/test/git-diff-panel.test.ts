import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type {
  GitDiffResponse,
  GitStatusResponse,
  Host,
  SessionSummary,
  Workspace,
} from '../src/lib/api';
import { resolveDraftSession } from '../src/lib/draftSession';
import { TranscriptStore } from '../src/lib/transcriptStore';

Object.assign(globalThis, { React });
setLocale('en-US');

const { GitDiffPanel, classifyDiffLine } = await import('../src/components/GitDiffPanel');
const { WorkspaceHeader } = await import('../src/components/WorkspaceHeader');
const { DraftSessionView } = await import('../src/components/DraftSessionView');
const { ConsoleArtifacts } = await import('../src/views/console/ConsoleArtifacts');
const { inspectorAvailability } = await import('../src/views/console/consoleViewModel');

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

const localHost: Host = {
  id: 'host-local',
  name: 'Local Workstation',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: 1_000,
  error: null,
  serverVersion: '0.1.60',
  providers: ['codex', 'agy', 'claude-code'],
};

const sshHost: Host = {
  ...localHost,
  id: 'host-ssh',
  name: 'Remote SSH',
  kind: 'ssh',
};

const sampleWorkspace: Workspace = {
  id: 'ws-demo',
  projectId: 'proj-demo',
  hostId: localHost.id,
  cwd: 'C:\\Projects\\demo-repo',
  branch: 'main',
  kind: 'checkout',
  parentWorkspaceId: null,
  verification: {
    id: 'pm-1',
    hostId: localHost.id,
    workspaceId: 'ws-demo',
    localRoot: 'C:\\Projects\\demo-repo',
    hostRoot: 'C:\\Projects\\demo-repo',
    state: 'verified',
    platform: 'win32',
    caseSensitivity: 'insensitive',
    homePath: null,
    verifiedAt: 1_000,
    errorCode: null,
    error: null,
  },
};

const sampleStatus: GitStatusResponse = {
  isGitRepo: true,
  repoRoot: 'C:\\Projects\\demo-repo',
  branch: 'feat/git-panel',
  upstream: 'origin/feat/git-panel',
  ahead: 2,
  behind: 1,
  staged: [{ path: 'src/app.ts', status: 'M' }],
  unstaged: [{ path: 'src/view.tsx', status: 'M' }],
  untracked: [{ path: 'docs/notes.md', status: '?' }],
  totalChanged: 3,
};

const sampleDiff: GitDiffResponse = {
  isGitRepo: true,
  scope: 'unstaged',
  baseRef: null,
  files: [
    {
      path: 'src/view.tsx',
      status: 'M',
      additions: 2,
      deletions: 1,
      binary: false,
      truncated: false,
      diff: [
        'diff --git a/src/view.tsx b/src/view.tsx',
        '--- a/src/view.tsx',
        '+++ b/src/view.tsx',
        '@@ -1,2 +1,3 @@',
        '-const oldVal = 1;',
        '+const newVal = 2;',
        '+export { newVal };',
      ].join('\n'),
    },
  ],
  totalAdditions: 2,
  totalDeletions: 1,
  truncated: false,
};

test('classifyDiffLine tags additions, deletions, hunks, metadata, and context accurately', () => {
  assert.equal(classifyDiffLine('+added line'), 'add');
  assert.equal(classifyDiffLine('-removed line'), 'del');
  assert.equal(classifyDiffLine('@@ -1,3 +1,4 @@'), 'hunk');
  assert.equal(classifyDiffLine('diff --git a/a.ts b/a.ts'), 'meta');
  assert.equal(classifyDiffLine('+++ b/a.ts'), 'meta');
  assert.equal(classifyDiffLine('--- a/a.ts'), 'meta');
  assert.equal(classifyDiffLine(' unchanged line'), 'ctx');
});

test('GitDiffPanel renders branch summary, 3 diff scope tabs, collapsible diff, and commit/push controls', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(GitDiffPanel, {
      hostId: localHost.id,
      cwd: sampleWorkspace.cwd,
      hostKind: 'local',
      onClose: () => {},
      initialStatus: sampleStatus,
      initialDiff: sampleDiff,
    }),
  );

  assert.match(html, /data-testid="git-diff-panel"/);
  assert.match(html, /feat\/git-panel/);
  assert.match(html, /3 changed/);
  assert.match(html, /aria-selected="true"[^>]*data-git-scope="unstaged"/);
  assert.match(html, /aria-selected="false"[^>]*data-git-scope="staged"/);
  assert.match(html, /aria-selected="false"[^>]*data-git-scope="branch"/);
  assert.match(html, /data-git-file="src\/view\.tsx"/);
  assert.match(html, /git-diff-line--add/);
  assert.match(html, /git-diff-line--del/);
  assert.match(html, /data-git-action="suggest"/);
  assert.match(html, /data-git-action="commit"/);
  assert.match(html, /data-git-action="push"/);

  setLocale('zh-CN');
  const zhHtml = renderToStaticMarkup(
    createElement(GitDiffPanel, {
      hostId: localHost.id,
      cwd: sampleWorkspace.cwd,
      hostKind: 'local',
      onClose: () => {},
      initialStatus: sampleStatus,
      initialDiff: sampleDiff,
    }),
  );
  assert.match(zhHtml, /Git 变更检查器/);
  assert.match(zhHtml, /未暂存/);
  assert.match(zhHtml, /已暂存/);
  assert.match(zhHtml, /分支对比/);
  assert.match(zhHtml, /自动生成提交信息/);
  setLocale('en-US');
});

test('GitDiffPanel handles missing workspace, remote host, and non-git repo states cleanly', () => {
  setLocale('en-US');
  const noCwd = renderToStaticMarkup(
    createElement(GitDiffPanel, {
      hostId: localHost.id,
      cwd: null,
      hostKind: 'local',
      onClose: () => {},
    }),
  );
  assert.match(noCwd, /Select a session or workspace directory/);

  const remote = renderToStaticMarkup(
    createElement(GitDiffPanel, {
      hostId: sshHost.id,
      cwd: '/srv/app',
      hostKind: 'ssh',
      onClose: () => {},
    }),
  );
  assert.match(remote, /local Hosts only/);

  const nonRepo = renderToStaticMarkup(
    createElement(GitDiffPanel, {
      hostId: localHost.id,
      cwd: sampleWorkspace.cwd,
      hostKind: 'local',
      onClose: () => {},
      initialStatus: { ...sampleStatus, isGitRepo: false, branch: null, totalChanged: 0 },
    }),
  );
  assert.match(nonRepo, /not a Git repository/);
});

test('WorkspaceHeader, ConsoleArtifacts, and inspectorAvailability wire the git inspector mode', () => {
  setLocale('en-US');
  const headerHtml = renderToStaticMarkup(
    createElement(WorkspaceHeader, {
      title: 'Demo',
      railCollapsed: false,
      onToggleRail: () => {},
      inspector: 'git',
      inspectorOpen: true,
      onInspector: () => {},
    }),
  );
  assert.match(headerHtml, /data-inspector-mode="git"/);
  assert.match(headerHtml, /data-inspector-mode="git"[^>]*aria-pressed="true"/);

  const availWithCwd = inspectorAvailability(null, null, false, 0, sampleWorkspace.cwd);
  assert.equal(availWithCwd.git, true);
  const availWithoutCwd = inspectorAvailability(null, null, false, 0, null);
  assert.equal(availWithoutCwd.git, false);

  const artifactsSource = fs.readFileSync(
    path.resolve(here, '../src/views/console/ConsoleArtifacts.tsx'),
    'utf8',
  );
  assert.match(artifactsSource, /key="inspector-git"/);
  assert.match(artifactsSource, /cacheKey="inspector-git"/);

  const session: SessionSummary = {
    id: 'sess-1',
    title: 'Test',
    cwd: sampleWorkspace.cwd,
    nativeProjectId: null,
    projectId: null,
    source: 'codex',
    updatedAt: 100,
    createdAt: 100,
    status: 'idle',
    model: 'gpt-5',
    reasoningEffort: null,
    preview: null,
    liveOwner: null,
    ownership: 'unknown',
  };
  const artifactsHtml = renderToStaticMarkup(
    createElement(ConsoleArtifacts, {
      artifactOpen: true,
      panelMode: 'git',
      resizing: null,
      startResize: () => {},
      services: [],
      hosts: [localHost],
      activeTab: null,
      openServiceTab: () => {},
      setArtifactOpen: () => {},
      selectedHostId: localHost.id,
      selectedSessionId: session.id,
      session,
      activeCwd: sampleWorkspace.cwd,
      selectedHost: localHost,
      selectedClaude: false,
      preview: null,
      setPreview: () => {},
      openMedia: () => {},
      structure: [],
      store: new TranscriptStore(),
      approvals: [],
      approvalBusyId: null,
      decideApproval: async () => {},
      selectSession: () => {},
      terminalHandoff: null,
      onHandoffPasted: () => {},
    }),
  );
  assert.match(artifactsHtml, /pane-splitter--artifact/);
});

test('DraftSessionView renders isolated Git worktree switch for unlocked local workspace drafts', () => {
  setLocale('zh-CN');
  const draft = resolveDraftSession({
    hosts: [localHost],
    logicalProjects: [],
    workspaces: [sampleWorkspace],
    selectedHostId: localHost.id,
  });
  const html = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft,
      hosts: [localHost],
      workspaces: [sampleWorkspace],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.match(html, /data-testid="draft-worktree-section"/);
  assert.match(html, /data-draft-worktree-toggle="true"/);
  assert.match(html, /在独立 Git Worktree 中启动/);

  // Locked workspace or remote SSH host hides the local worktree switch
  const lockedHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: { ...draft, lockWorkspace: true },
      hosts: [localHost],
      workspaces: [sampleWorkspace],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.doesNotMatch(lockedHtml, /data-draft-worktree-toggle="true"/);

  const remoteDraft = resolveDraftSession({
    hosts: [sshHost],
    logicalProjects: [],
    workspaces: [{ ...sampleWorkspace, hostId: sshHost.id }],
    selectedHostId: sshHost.id,
  });
  const remoteHtml = renderToStaticMarkup(
    createElement(DraftSessionView, {
      draft: remoteDraft,
      hosts: [sshHost],
      workspaces: [{ ...sampleWorkspace, hostId: sshHost.id }],
      onChangeDraft: () => {},
      onSessionCreated: () => {},
    }),
  );
  assert.doesNotMatch(remoteHtml, /data-draft-worktree-toggle="true"/);
  setLocale('en-US');
});

test('50-git-diff-panel.css obeys theme token, zero literal color, and zero static color transition rules', () => {
  const themeCss = fs.readFileSync(path.join(stylesDir, 'theme.css'), 'utf8');
  const darkBlock = themeCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
  const definedVars = new Set(
    [...darkBlock.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((match) => match[1]),
  );

  const raw = fs.readFileSync(path.join(stylesDir, 'components/50-git-diff-panel.css'), 'utf8');
  const lines = raw.split(/\r?\n/).length;
  assert.ok(lines <= 550, `50-git-diff-panel.css must remain <= 550 lines (got ${lines})`);

  const clean = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(clean), false, 'no hex color literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(clean), false, 'no rgb/hsl literals');
  assert.equal(/\btransition\s*:/i.test(clean), false, 'no static color transitions');

  const usedVars = [
    ...new Set([...clean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1])),
  ];
  const undefinedVars = usedVars.filter(
    (name) => !name.startsWith('--artifact-width') && !definedVars.has(name),
  );
  assert.deepEqual(undefinedVars, [], 'all referenced CSS vars must exist in theme.css');
});
