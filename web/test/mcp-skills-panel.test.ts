import assert from 'node:assert/strict';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import '../src/i18n/settingsCatalogs';

import type {
  Host,
  McpServerView,
  SkillDetail,
  SkillSummary,
  VerifiedLocalWorkspaceSummary,
} from '../src/lib/api';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import {
  buildSkillScaffold,
  filterMcpServers,
  filterSkills,
  formatByteSize,
  parseArgsLines,
  SKILL_MAX_BYTES,
  utf8ByteLength,
} from '../src/views/settings/mcpSkills/helpers';
import { loadCss } from './cssStyles';

Object.assign(globalThis, { React });
const { SettingsDrawer } = await import('../src/views/SettingsDrawer');
const { McpSkillsPanel } = await import('../src/views/settings/mcpSkills/McpSkillsPanel');

const SAMPLE_SERVERS: McpServerView[] = [
  {
    id: 'codex:filesystem',
    name: 'filesystem',
    source: 'codex',
    sourceLabel: 'codex-global',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace'],
    url: null,
    enabled: true,
    envKeys: [{ key: 'FS_TOKEN', masked: '••••' }],
    headerKeys: [],
  },
  {
    id: 'claude:remote-docs',
    name: 'remote-docs',
    source: 'claude',
    sourceLabel: 'claude-global',
    transport: 'sse',
    command: null,
    args: [],
    url: 'https://mcp.example.com/sse',
    enabled: false,
    envKeys: [],
    headerKeys: [{ key: 'Authorization', masked: '••••' }],
  },
];

const SAMPLE_WORKSPACES: VerifiedLocalWorkspaceSummary[] = [
  { id: 'ws-1', projectId: 'proj-1', projectName: 'Core', label: 'Core / repo' },
];

const SAMPLE_SKILLS: SkillSummary[] = [
  {
    id: 'repo-review',
    scope: 'project',
    source: 'agents',
    sourceLabel: 'project:agents',
    workspaceId: 'ws-1',
    name: 'Repo Review',
    description: 'Check repository diffs before merge',
    enabled: true,
    bytes: 512,
    preview: 'Run tests and inspect security boundaries.',
    updatedAt: 1_700_000_000_000,
  },
  {
    id: 'global-notes',
    scope: 'global',
    source: 'codex',
    sourceLabel: 'global:codex',
    workspaceId: null,
    name: 'Global Notes',
    description: 'Reusable note templates',
    enabled: false,
    bytes: 1_536,
    preview: 'Organize engineering notes.',
    updatedAt: 1_700_000_000_000,
  },
];

const SAMPLE_DETAIL: SkillDetail = {
  ...SAMPLE_SKILLS[0]!,
  content: '---\nname: Repo Review\ndescription: Check repository diffs before merge\n---\n\n# Repo Review\n',
};

test('MCP & Skills pure helpers filter, format bytes, parse args, and scaffold SKILL.md', () => {
  assert.deepEqual(
    filterMcpServers(SAMPLE_SERVERS, 'codex', '').map((s) => s.id),
    ['codex:filesystem'],
  );
  assert.deepEqual(
    filterMcpServers(SAMPLE_SERVERS, 'all', 'authorization').map((s) => s.id),
    ['claude:remote-docs'],
  );
  assert.deepEqual(
    filterSkills(SAMPLE_SKILLS, 'project', '').map((s) => s.id),
    ['repo-review'],
  );
  assert.deepEqual(
    filterSkills(SAMPLE_SKILLS, 'all', 'templates').map((s) => s.id),
    ['global-notes'],
  );
  assert.deepEqual(parseArgsLines(' -y \n\n @acme/pkg \r\n'), ['-y', '@acme/pkg']);
  assert.equal(formatByteSize(512), '512 B');
  assert.equal(formatByteSize(2048), '2.0 KB');

  const scaffold = buildSkillScaffold({
    id: 'code-audit',
    name: 'Code Audit',
    description: 'Audit PR security',
    heading: 'Instructions',
    step1: 'Check inputs',
    step2: 'Verify bounds',
  });
  assert.match(scaffold, /^---\nname: Code Audit\ndescription: Audit PR security\n---/);
  assert.ok(utf8ByteLength(scaffold) < SKILL_MAX_BYTES);
});

test('McpSkillsPanel renders MCP servers tab with masked env/header badges and zero raw secrets', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    createElement(McpSkillsPanel, {
      initialTab: 'mcp',
      initialServers: SAMPLE_SERVERS,
    }),
  );

  assert.match(html, /data-testid="mcp-servers-tab"/);
  assert.match(html, /data-mcp-server="codex:filesystem"/);
  assert.match(html, /data-mcp-server="claude:remote-docs"/);
  assert.match(html, /FS_TOKEN/);
  assert.match(html, /Authorization/);
  assert.match(html, /••••/);
  assert.match(html, /https:\/\/mcp\.example\.com\/sse/);
  assert.match(html, /npx -y @modelcontextprotocol\/server-filesystem \/workspace/);
});

test('McpSkillsPanel renders Skills tab with global/project scopes, workspace picker, and markdown detail', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(McpSkillsPanel, {
      initialTab: 'skills',
      initialSkills: SAMPLE_SKILLS,
      initialWorkspaces: SAMPLE_WORKSPACES,
      initialSelectedSkill: SAMPLE_DETAIL,
    }),
  );

  assert.match(html, /data-testid="skills-manager-tab"/);
  assert.match(html, /data-skill-item="repo-review"/);
  assert.match(html, /data-skill-item="global-notes"/);
  assert.match(html, /data-skill-detail="repo-review"/);
  assert.match(html, /Core \/ repo/);
  assert.match(html, /# Repo Review/);
  assert.match(html, /新建技能/);
});

test('SettingsDrawer splits MCP and Skills into distinct groups and CSS keeps zero literal colors', () => {
  setLocale('en-US');
  configureDesktopBridge(createBrowserDesktopBridge());
  const html = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u1', username: 'alice', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async (h: Host) => h,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'mcp',
    }),
  );

  assert.match(html, /id="settings-group-mcp"/);
  assert.match(html, /id="settings-group-skills"/);
  assert.match(html, /aria-label="MCP Servers"/);
  assert.match(html, /data-settings-section="mcp-servers"/);
  assert.doesNotMatch(html, /class="mcp-subtabs"/);

  const skillsHtml = renderToStaticMarkup(
    createElement(SettingsDrawer, {
      user: { id: 'u1', username: 'alice', role: 'admin' },
      hosts: [],
      logicalProjects: [],
      onLogicalProjectsChange: () => {},
      onSetHostEnabled: async (h: Host) => h,
      onAddHost: () => {},
      onImportSshConfig: () => {},
      onEditHost: () => {},
      onClose: () => {},
      onAttentionMutedChange: () => {},
      onSignedOut: () => {},
      onNewSession: () => {},
      onDelegateTask: () => {},
      initialGroup: 'skills',
    }),
  );
  assert.match(skillsHtml, /data-settings-section="skills-manager"/);
  assert.doesNotMatch(skillsHtml, /class="mcp-subtabs"/);

  const css = loadCss('components/12e-settings-mcp-skills.css');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(/i);
});
