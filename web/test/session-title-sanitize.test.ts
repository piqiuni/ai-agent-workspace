import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import type { Host, SessionSummary } from '../src/lib/api';
import {
  sanitizeSessionDisplayTitle,
  stripInternalSessionXml,
} from '../src/lib/sessionTitle';
import { groupHostWorkspaces } from '../src/lib/projectGroups';
import { WorkspaceOnboardingCard } from '../src/components/WorkspaceOnboardingCard';
import { RecentSessions } from '../src/components/RecentSessions';
import { WorkspaceSessionTabBar } from '../src/views/workspace/WorkspaceSessionTabBar';
import { PaseoHostTree } from '../src/components/rail/PaseoHostTree';

Object.assign(globalThis, { React });

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.resolve(here, '../src/styles');

const host: Host = {
  id: 'win',
  name: 'win',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: Date.now(),
  error: null,
  serverVersion: '0.1.75',
};

const baseSession = (overrides: Partial<SessionSummary>): SessionSummary => ({
  id: 's-1',
  hostId: host.id,
  title: 'Untitled',
  cwd: 'C:\\Projects\\demo-app',
  nativeProjectId: null,
  projectId: null,
  source: 'agy-local',
  updatedAt: Date.now() - 120_000,
  createdAt: Date.now() - 300_000,
  status: 'idle',
  model: null,
  reasoningEffort: null,
  preview: null,
  liveOwner: null,
  ownership: 'linked-readonly',
  ...overrides,
});

test('stripInternalSessionXml removes paired and unclosed leading internal XML wrappers', () => {
  assert.equal(
    stripInternalSessionXml(
      '<chat-history-summary>\nOld context\n</chat-history-summary>\n  Fix   login bug  ',
    ),
    'Fix login bug',
  );
  assert.equal(
    stripInternalSessionXml('<chat-history-summary>truncated compaction summary...'),
    '',
  );
  assert.equal(
    stripInternalSessionXml('<CONTEXT_SUMMARY>internal summary</CONTEXT_SUMMARY>'),
    '',
  );
  assert.equal(
    stripInternalSessionXml('<CONTEXT_SUMMARY>truncated context'),
    '',
  );
  assert.equal(
    stripInternalSessionXml('<SYSTEM_MESSAGE>[Message] board #1</SYSTEM_MESSAGE>'),
    '',
  );
  assert.equal(
    stripInternalSessionXml('<SYSTEM_MESSAGE>unclosed leading system msg'),
    '',
  );
  assert.equal(
    stripInternalSessionXml('<ADDITIONAL_METADATA>time=now</ADDITIONAL_METADATA>\nShip patch'),
    'Ship patch',
  );
  assert.equal(
    stripInternalSessionXml('<USER_REQUEST>\nRefactor auth\n</USER_REQUEST>'),
    'Refactor auth',
  );
  assert.equal(
    stripInternalSessionXml(
      '<chat-history-summary>unclosed old\n<USER_REQUEST>Real task</USER_REQUEST>',
    ),
    'Real task',
  );
  assert.equal(
    stripInternalSessionXml(
      '<SYSTEM_MESSAGE>Example <USER_REQUEST>ignored</USER_REQUEST></SYSTEM_MESSAGE>\nActual prompt',
    ),
    'Actual prompt',
  );
  assert.equal(
    stripInternalSessionXml('<USER_REQUEST>Open-ended request'),
    'Open-ended request',
  );
  assert.equal(
    stripInternalSessionXml('</chat-history-summary> Clean title'),
    'Clean title',
  );
  assert.equal(
    stripInternalSessionXml('Fix <chat-history-summary> leak in titles'),
    'Fix <chat-history-summary> leak in titles',
  );
});

test('sanitizeSessionDisplayTitle falls back cleanly to preview or <workspaceName> · <relativeTime>', () => {
  assert.equal(
    sanitizeSessionDisplayTitle('<chat-history-summary>truncated', {
      fallbackText: '<USER_REQUEST>Recover session</USER_REQUEST>',
      workspaceName: 'sovrel',
      relativeTime: '2m ago',
    }),
    'Recover session',
  );
  assert.equal(
    sanitizeSessionDisplayTitle('<chat-history-summary>truncated', {
      fallbackText: '<CONTEXT_SUMMARY>also internal',
      workspaceName: 'sovrel',
      relativeTime: '2m ago',
    }),
    'sovrel · 2m ago',
  );
  assert.equal(
    sanitizeSessionDisplayTitle('<SYSTEM_MESSAGE>noise', {
      cwd: 'C:\\Projects\\ai-agent-workspace',
      relativeTime: '5 分钟前',
    }),
    'ai-agent-workspace · 5 分钟前',
  );
  assert.equal(
    sanitizeSessionDisplayTitle('<ADDITIONAL_METADATA>meta', {
      cwd: '/srv/my-repo/',
    }),
    'my-repo',
  );
  assert.equal(
    sanitizeSessionDisplayTitle('<chat-history-summary>', {
      untitledLabel: '未命名会话',
    }),
    '未命名会话',
  );
});

test('Quick Resume, RecentSessions, TabBar, and PaseoHostTree never render raw XML wrapper tags', () => {
  setLocale('zh-CN');
  const dirtySession = baseSession({
    id: 'dirty-1',
    title: '<chat-history-summary>Compacted conversation payload',
    preview: '<CONTEXT_SUMMARY>also compacted',
    updatedAt: Date.now() - 180_000,
  });
  const pairedSession = baseSession({
    id: 'paired-1',
    title: '<CONTEXT_SUMMARY>old</CONTEXT_SUMMARY>\n<USER_REQUEST>修复标题泄漏</USER_REQUEST>',
    updatedAt: Date.now() - 60_000,
  });

  const resumeHtml = renderToStaticMarkup(
    createElement(WorkspaceOnboardingCard, {
      scopeHostName: '全部 Host',
      hostCount: 1,
      visibleSessionCount: 2,
      cliProbe: { status: 'ready', detail: 'CODEX ready' },
      recentSessions: [
        { hostId: host.id, hostName: host.name, session: dirtySession },
        { hostId: host.id, hostName: host.name, session: pairedSession },
      ],
      onCheckCli: () => undefined,
      onAddHost: () => undefined,
      onNewSession: () => undefined,
    }),
  );
  assert.match(resumeHtml, /data-testid="workspace-quick-resume"/);
  assert.doesNotMatch(resumeHtml, /chat-history-summary|CONTEXT_SUMMARY|USER_REQUEST/i);
  assert.match(resumeHtml, /demo-app · /);
  assert.match(resumeHtml, /修复标题泄漏/);
  assert.match(resumeHtml, /workbench-resume__item-host/);
  assert.doesNotMatch(resumeHtml, /class="chip"/);
  assert.match(resumeHtml, /新建会话/);
  assert.match(resumeHtml, /重新检测 CLI/);
  assert.match(resumeHtml, /添加 Host/);
  assert.match(resumeHtml, /查看新手引导/);

  const recentHtml = renderToStaticMarkup(
    createElement(RecentSessions, {
      hosts: [host],
      sessionsByHost: new Map([[host.id, [dirtySession, pairedSession]]]),
      loading: false,
      archived: false,
      warning: null,
      onRetry: () => undefined,
      onSelect: () => undefined,
      onNew: () => undefined,
    }),
  );
  assert.doesNotMatch(recentHtml, /chat-history-summary|CONTEXT_SUMMARY|USER_REQUEST/i);
  assert.match(recentHtml, /demo-app · /);
  assert.match(recentHtml, /修复标题泄漏/);

  const tabHtml = renderToStaticMarkup(
    createElement(WorkspaceSessionTabBar, {
      workspaceName: 'demo-app',
      workspaceKey: 'win::c:/projects/demo-app',
      items: [
        {
          id: 'agent:win:dirty-1',
          kind: 'agent',
          hostId: host.id,
          session: dirtySession,
          title: dirtySession.title,
          running: false,
          approval: false,
          dormant: false,
        },
      ],
      activeId: 'agent:win:dirty-1',
      compact: false,
      workspaceSessions: [{ hostId: host.id, hostName: host.name, session: dirtySession }],
      defaultPickerOpen: true,
      onSelect: () => undefined,
      onClose: () => undefined,
      onSelectWorkspaceSession: () => undefined,
      onNewSession: () => undefined,
    }),
  );
  assert.doesNotMatch(tabHtml, /chat-history-summary|CONTEXT_SUMMARY/i);
  assert.match(tabHtml, /demo-app · /);

  const hostNodes = groupHostWorkspaces(
    [host],
    new Map([[host.id, [dirtySession]]]),
    new Map(),
    [],
    {
      workspaces: [
        {
          id: 'ws-demo',
          hostId: host.id,
          projectId: 'proj-demo',
          cwd: dirtySession.cwd!,
          kind: 'checkout',
          branch: 'main',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    },
  );
  const wsKey = hostNodes[0]!.workspaces[0]!.workspaceKey;
  const treeHtml = renderToStaticMarkup(
    createElement(PaseoHostTree, {
      hostNodes,
      selectedWorkspaceKey: wsKey,
      collapsedHosts: new Set(),
      expandedUnmanaged: new Set(),
      expandedWorkspaces: new Set([wsKey]),
      onToggleHost: () => undefined,
      onToggleUnmanaged: () => undefined,
      onSelectWorkspace: () => undefined,
      onAddWorkspace: () => undefined,
      onNewSessionForWorkspace: () => undefined,
    }),
  );
  assert.doesNotMatch(treeHtml, /chat-history-summary|CONTEXT_SUMMARY/i);
  assert.match(treeHtml, /demo-app · /);
});

test('83-quick-resume-borderless.css removes outer and row borders using theme variables only', () => {
  const componentsCss = fs.readFileSync(path.join(stylesDir, 'components.css'), 'utf8');
  assert.match(componentsCss, /83-quick-resume-borderless\.css/);

  const css = fs.readFileSync(
    path.join(stylesDir, 'components/83-quick-resume-borderless.css'),
    'utf8',
  );
  const cleanCss = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(cleanCss), false, 'no hex color literals');
  assert.equal(/\b(?:rgb|rgba|hsl|hsla)\s*\(/i.test(cleanCss), false, 'no rgb/hsl literals');
  assert.match(cleanCss, /border:\s*0/);
  assert.match(cleanCss, /box-shadow:\s*none/);
  assert.match(cleanCss, /background:\s*transparent/);
});
