import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { configureDesktopBridge, createBrowserDesktopBridge } from '../src/lib/desktop';
import { deriveProjectImportCandidates, filterGroupsBySource } from '../src/lib/projectImport';
import { filterMcpServers, filterSkills } from '../src/views/settings/mcpSkills/helpers';

Object.assign(globalThis, { React });
configureDesktopBridge(createBrowserDesktopBridge());

const { CodexAccountsSection } = await import('../src/views/accounts/CodexAccountsSection');
const { ClaudeAccountsSection } = await import('../src/views/accounts/ClaudeAccountsSection');
const { ProjectImportDialog } = await import('../src/views/ProjectImportDialog');
const { OnboardingWizard } = await import('../src/views/onboarding/OnboardingWizard');
const { GitWorktreesPanel } = await import('../src/views/settings/GitWorktreesPanel');
const { DeviceStoragePanel } = await import('../src/views/settings/DeviceStoragePanel');
const { McpServersTab } = await import('../src/views/settings/mcpSkills/McpServersTab');
const { SkillsManagerTab } = await import('../src/views/settings/mcpSkills/SkillsManagerTab');
const { GitHubAuthCard } = await import('../src/views/settings/GitHubAuthCard');

test('#18 CodexAccountsSection & ClaudeAccountsSection render relay metadata and sync badges', () => {
  setLocale('zh-CN');
  const codexHtml = renderToStaticMarkup(
    createElement(CodexAccountsSection, {
      codex: {
        currentPresent: true,
        activeAccountId: 'c1',
        accounts: [
          {
            id: 'c1',
            label: 'FastRelay',
            email: null,
            authMode: 'relay',
            planType: null,
            accountId: null,
            maskedSecret: 'sk-...9999',
            relay: {
              baseUrl: 'https://relay.example.com/v1',
              wireApi: 'responses',
              defaultModel: 'gpt-5-codex',
              providerKey: 'sovrel_relay_test',
            },
            syncedModelGateway: true,
            syncedRelayQuota: true,
            isActive: true,
            createdAt: Date.now(),
            lastUsedAt: null,
            rateLimits: null,
          },
        ],
      },
      busy: false,
      onSnapshotCurrent: () => {},
      onAddApiKey: () => {},
      onAddRelay: () => {},
      onSwitch: () => {},
      onRename: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(codexHtml, /data-testid="codex-mode-official"/);
  assert.match(codexHtml, /data-testid="codex-mode-relay"/);
  assert.match(codexHtml, /https:\/\/relay\.example\.com\/v1/);
  assert.match(codexHtml, /已同步网关/);
  assert.match(codexHtml, /已同步额度/);

  const claudeHtml = renderToStaticMarkup(
    createElement(ClaudeAccountsSection, {
      claude: {
        currentPresent: true,
        activeAccountId: 'cl1',
        accounts: [
          {
            id: 'cl1',
            label: 'ClaudeRelay',
            email: null,
            authMode: 'relay',
            maskedSecret: 'sk-...1234',
            relay: {
              baseUrl: 'https://anthropic-relay.example.com',
              authField: 'ANTHROPIC_AUTH_TOKEN',
              defaultModel: 'claude-sonnet-4-5',
            },
            syncedModelGateway: false,
            syncedRelayQuota: true,
            isActive: true,
            createdAt: Date.now(),
            lastUsedAt: null,
          },
        ],
      },
      busy: false,
      onSnapshotCurrent: () => {},
      onAddRelay: () => {},
      onSwitch: () => {},
      onRename: () => {},
      onDelete: () => {},
    }),
  );
  assert.match(claudeHtml, /data-testid="claude-accounts-section"/);
  assert.match(claudeHtml, /ANTHROPIC_AUTH_TOKEN/);
  assert.match(claudeHtml, /data-testid="claude-relay-form"/);
});

test('#19 ProjectImportDialog & OnboardingWizard Step 3 render source pills and opt-in import', () => {
  setLocale('zh-CN');
  const derived = deriveProjectImportCandidates({
    hosts: [{ id: 'h1', name: 'local', kind: 'local', status: 'online' } as any],
    projectsByHost: new Map(),
    sessionsByHost: new Map(),
    discoveredByHost: new Map([
      [
        'h1',
        [
          {
            cwd: '/srv/alpha',
            name: 'alpha',
            sources: ['codex', 'agy'],
            discoveryNotes: ['codex config.toml', 'antigravity'],
            existsOnDisk: true,
            alreadyRegistered: false,
            registeredWorkspaceId: null,
            logicalProjectId: null,
            state: 'new',
          },
        ],
      ],
    ]),
    logicalProjects: [],
    workspaces: [],
  });
  assert.equal(filterGroupsBySource(derived.groups, 'agy').length, 1);
  assert.equal(filterGroupsBySource(derived.groups, 'paseo').length, 0);

  const dialogHtml = renderToStaticMarkup(
    createElement(ProjectImportDialog, {
      hosts: [{ id: 'h1', name: 'local', kind: 'local', status: 'online' } as any],
      logicalProjects: [],
      onClose: () => {},
      onImported: () => {},
      initialGroups: derived.groups,
    }),
  );
  assert.match(dialogHtml, /data-testid="project-import-source-pills"/);
  assert.match(dialogHtml, /data-source-badge="codex"/);
  assert.match(dialogHtml, /data-source-badge="agy"/);

  const wizardHtml = renderToStaticMarkup(
    createElement(OnboardingWizard, {
      initialOpen: true,
      initialStep: 3,
      autoProbe: false,
      initialDiscovered: [
        {
          cwd: '/srv/beta',
          name: 'beta',
          sources: ['claude', 'paseo'],
          discoveryNotes: ['claude.json'],
          existsOnDisk: true,
          alreadyRegistered: false,
          registeredWorkspaceId: null,
          logicalProjectId: null,
          state: 'new',
        },
      ],
    }),
  );
  assert.match(wizardHtml, /data-testid="onboarding-import-step"/);
  assert.match(wizardHtml, /扫描并导入已有 CLI 工作区/);
  assert.match(wizardHtml, /data-testid="onboarding-import-skip-step"/);
});

test('#20 GitWorktreesPanel & #21 DeviceStoragePanel render multi-repo and stale/refreshing badges', () => {
  setLocale('zh-CN');
  const wtHtml = renderToStaticMarkup(
    createElement(GitWorktreesPanel, {
      hosts: [{ id: 'h1', name: 'local', kind: 'local', status: 'online' } as any],
      logicalProjects: [],
      autoLoad: false,
      initialWorktrees: [
        {
          path: '/repo/main',
          head: 'abcdef12',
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
      ],
    }),
  );
  assert.match(wtHtml, /全部仓库/);
  assert.match(wtHtml, /data-worktree-branch="main"/);

  const storageHtml = renderToStaticMarkup(
    createElement(DeviceStoragePanel, {
      hosts: [{ id: 'h1', name: 'local', kind: 'local', status: 'online' } as any],
      autoLoad: false,
      initialReport: {
        hostId: 'h1',
        hostName: 'local',
        hostKind: 'local',
        scannedAt: Date.now(),
        scanMethod: 'local-fs',
        homeDir: '/home/u',
        totalBytes: 1024,
        reclaimableBytes: 512,
        protectedBytes: 512,
        agents: [],
        warnings: [],
        stale: true,
        refreshing: true,
      },
    }),
  );
  assert.match(storageHtml, /data-testid="storage-refreshing-badge"/);
  assert.match(storageHtml, /后台刷新中/);
});

test('#22 MCP & Skills tabs render Scope x Client badges and filters', () => {
  setLocale('zh-CN');
  const mcpServers = [
    {
      id: 'project:ws1:dotmcp:fs',
      name: 'fs',
      source: 'claude' as const,
      sourceLabel: 'claude-project' as const,
      scope: 'project' as const,
      workspaceId: 'ws1',
      workspaceName: 'Sovrel',
      clients: ['claude' as const],
      origin: '.mcp.json',
      readOnly: true,
      transport: 'stdio' as const,
      command: 'npx',
      args: [],
      url: null,
      enabled: true,
      envKeys: [],
      headerKeys: [],
    },
    {
      id: 'agy:helper',
      name: 'helper',
      source: 'agy' as const,
      sourceLabel: 'agy-global' as const,
      scope: 'global' as const,
      clients: ['agy' as const],
      transport: 'stdio' as const,
      command: 'node',
      args: [],
      url: null,
      enabled: true,
      envKeys: [],
      headerKeys: [],
    },
  ];
  assert.equal(filterMcpServers(mcpServers, 'all', '', 'project', 'claude').length, 1);
  assert.equal(filterMcpServers(mcpServers, 'all', '', 'global', 'agy').length, 1);

  const mcpHtml = renderToStaticMarkup(createElement(McpServersTab, { initialServers: mcpServers }));
  assert.match(mcpHtml, /data-testid="mcp-scope-filter"/);
  assert.match(mcpHtml, /data-testid="mcp-client-filter"/);
  assert.match(mcpHtml, /项目：Sovrel/);
  assert.match(mcpHtml, /data-mcp-client-badge="agy"/);

  const skills = [
    {
      id: 'shared-s',
      scope: 'global' as const,
      source: 'agents' as const,
      sourceLabel: 'global:agents',
      workspaceId: null,
      clients: ['codex' as const, 'claude' as const, 'agy' as const],
      name: 'Shared Skill',
      description: 'desc',
      enabled: true,
      bytes: 120,
      preview: 'hi',
      updatedAt: 0,
    },
  ];
  assert.equal(filterSkills(skills, 'global', '', 'agy').length, 1);
  const skillsHtml = renderToStaticMarkup(createElement(SkillsManagerTab, { initialSkills: skills }));
  assert.match(skillsHtml, /data-testid="skills-scope-filter"/);
  assert.match(skillsHtml, /data-testid="skills-client-filter"/);
  assert.match(skillsHtml, /data-skill-client-badge="codex"/);
  assert.match(skillsHtml, /data-skill-client-badge="claude"/);
  assert.match(skillsHtml, /data-skill-client-badge="agy"/);
});

test('#23 GitHubAuthCard shows 3-step Relay guide & local gh status without allowRegistration toggle', () => {
  setLocale('zh-CN');
  const html = renderToStaticMarkup(
    createElement(GitHubAuthCard, {
      isAdmin: true,
      initialStatus: { configured: false, deviceFlowEnabled: false, oauthFlowEnabled: false },
      initialGhStatus: { available: true, authenticated: true, username: 'octocat' },
    }),
  );
  assert.match(html, /data-testid="github-relay-setup-guide"/);
  assert.match(html, /https:\/\/github\.com\/settings\/applications\/new/);
  assert.match(html, /Enable Device Flow/);
  assert.match(html, /data-testid="github-local-gh-status"/);
  assert.match(html, /@octocat/);
  assert.doesNotMatch(html, /allowRegistration/i);

  for (const cssFile of [
    'web/src/styles/components/62-provider-accounts.css',
    'web/src/styles/components/12e-settings-mcp-skills.css',
  ]) {
    const css = fs.readFileSync(path.resolve(cssFile), 'utf8');
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|backdrop-filter/i);
  }
});
