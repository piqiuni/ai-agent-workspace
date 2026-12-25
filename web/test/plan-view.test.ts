import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RESERVED_PLUGIN_IDS } from '../../server/src/plugins/schema';
import { setLocale } from '../src/i18n/store';

Object.assign(globalThis, { React });
const { PlanView } = await import('../src/views/plan/PlanView');
const { PlanPhasesTab } = await import('../src/views/plan/PlanPhasesTab');
const {
  BUILT_IN_ACTIVITIES,
  BUILT_IN_ACTIVITY_IDS,
  createActivityRegistry,
  isBuiltInActivityId,
} = await import('../src/views/shell/activityRegistry');
const { ActivityBar, formatActivityShortcut } = await import('../src/views/shell/ActivityBar');
import type { PlanInitialData } from '../src/views/plan/PlanView';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const sampleInitialData: PlanInitialData = {
  config: {
    userId: 'u1',
    projectId: 'proj-1',
    mode: 'markdown',
    mdRoot: '.sovrel',
    roadmapPath: 'docs/roadmap.md',
    githubRepo: 'piqiuni/ai-agent-workspace',
    githubProjectNumber: 1,
    branchTemplate: 'feat/issue-{id}-{slug}',
    worktreeRoot: null,
    createdAt: 1,
    updatedAt: 1,
  },
  capabilities: {
    markdown: {
      available: true,
      mdRoot: '.sovrel',
      hasRoadmap: true,
    },
    github: {
      available: true,
      version: '2.95.0',
      supportsSubIssues: true,
      authenticated: true,
      login: 'piqiuni',
      scopes: ['repo', 'project'],
      missingScopes: [],
      remediationCommand: null,
      warning: null,
    },
  },
  items: [
    {
      id: 'MD-001',
      ref: 'MD-001',
      title: 'Build Plan canvas',
      type: 'feature',
      phase: 'M5.1',
      status: 'ready',
      priority: 'p0',
      ownerFiles: ['web/src/views/plan/**'],
      dependsOn: [],
      parentRef: null,
      githubIssue: '#224',
      dod: [
        { text: 'Render 6 columns', checked: true },
        { text: 'Check dark & light contrast', checked: false },
      ],
      body: '## Goal\nShip Plan canvas.',
      sourcePath: '.sovrel/issues/001-plan.md',
      bindings: [
        {
          id: 'b1',
          role: 'worktree',
          taskWorkspaceId: 'tw-1',
          hostId: 'local',
          sessionId: null,
          provider: 'codex',
          branch: 'feat/m5-plan',
        },
      ],
      updatedAt: 1,
    },
    {
      id: 'MD-002',
      ref: 'MD-002',
      title: 'Refine Plan styles',
      type: 'chore',
      phase: 'M5.1',
      status: 'in_progress',
      priority: 'p1',
      ownerFiles: ['web/src/views/plan/PlanView.tsx'],
      dependsOn: [],
      parentRef: null,
      githubIssue: null,
      dod: [],
      body: 'Polish',
      updatedAt: 1,
    },
  ],
  conflicts: [
    {
      leftRef: 'MD-001',
      leftTitle: 'Build Plan canvas',
      rightRef: 'MD-002',
      rightTitle: 'Refine Plan styles',
      leftPattern: 'web/src/views/plan/**',
      rightPattern: 'web/src/views/plan/PlanView.tsx',
      reason: 'glob',
    },
  ],
  phases: [
    {
      id: 'M5.1',
      title: 'Phase M5.1: Native PM UI',
      milestoneNumber: null,
      total: 2,
      done: 0,
      inProgress: 1,
      ready: 1,
      blocked: 0,
      items: [],
    },
  ],
  docs: [
    {
      path: 'docs/roadmap.md',
      title: 'M5 Roadmap',
      category: 'roadmap',
      updatedAt: 1,
    },
  ],
  selectedDoc: {
    path: 'docs/roadmap.md',
    content: '# M5 Roadmap\n\n- Built-in Plan domain\n',
    updatedAt: 1,
  },
};

test('ActivityRegistry registers plan domain at order 18 (Alt+3) and plugin schema reserves built-in IDs', () => {
  setLocale('en-US');
  assert.ok(BUILT_IN_ACTIVITY_IDS.includes('plan'));
  assert.equal(isBuiltInActivityId('plan'), true);
  assert.equal(RESERVED_PLUGIN_IDS.has('plan'), true);
  assert.equal(RESERVED_PLUGIN_IDS.has('workspaces'), true);
  assert.equal(RESERVED_PLUGIN_IDS.has('schedules'), true);

  const registry = createActivityRegistry();
  const planEntry = registry.get('plan');
  assert.ok(planEntry);
  assert.equal(planEntry.order, 18);
  assert.equal(registry.unregister('plan'), false);

  const idx = BUILT_IN_ACTIVITIES.findIndex((item) => item.id === 'plan');
  assert.equal(formatActivityShortcut(idx), 'Alt+3');

  const barHtml = renderToStaticMarkup(
    React.createElement(ActivityBar, {
      activities: BUILT_IN_ACTIVITIES,
      activeActivity: 'plan',
      onSelectActivity: () => {},
      attentionCount: 0,
      inboxLabel: 'Approval inbox',
      onOpenInbox: () => {},
      onOpenSettings: () => {},
    }),
  );
  assert.match(barHtml, /data-activity-id="plan"[^>]*data-shortcut="Alt\+3"[^>]*aria-current="page"/);
});

test('PlanView renders Board, Phases, Docs tabs and zh-CN localization cleanly under SSR', () => {
  const projects = [
    { id: 'proj-1', userId: 'u1', name: 'Sovrel App', createdAt: 1, updatedAt: 1, workspaces: [] },
  ];

  setLocale('en-US');
  const boardHtml = renderToStaticMarkup(
    React.createElement(PlanView, {
      logicalProjects: projects,
      initialTab: 'board',
      initialData: sampleInitialData,
    }),
  );
  assert.match(boardHtml, /data-testid="plan-view"/);
  assert.match(boardHtml, /data-testid="plan-board-tab"/);
  assert.match(boardHtml, /MD-001/);
  assert.match(boardHtml, /Build Plan canvas/);
  assert.match(boardHtml, /ownerFiles overlap/);
  assert.match(boardHtml, /gh 2\.95\.0/);

  const phasesHtml = renderToStaticMarkup(
    React.createElement(PlanPhasesTab, {
      projectId: 'proj-1',
      phases: sampleInitialData.phases,
      initialWaveConflicts: sampleInitialData.conflicts,
    }),
  );
  assert.match(phasesHtml, /Phase M5\.1/);
  assert.match(phasesHtml, /MD-001 &lt;-&gt; MD-002/);

  setLocale('zh-CN');
  const docsZh = renderToStaticMarkup(
    React.createElement(PlanView, {
      logicalProjects: projects,
      initialTab: 'docs',
      initialData: sampleInitialData,
    }),
  );
  assert.match(docsZh, /项目排期与看板/);
  assert.match(docsZh, /M5 Roadmap/);
});

test('72-m5-plan.css obeys CSS token, zero-literal, zero-static-transition, and <= 800 line rules', () => {
  const css = readFileSync(join(ROOT, 'src/styles/components/72-m5-plan.css'), 'utf8');
  const lines = css.split(/\r?\n/).length;
  assert.ok(lines <= 800, `72-m5-plan.css has ${lines} lines`);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'hex literal found');
  assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, 'rgb/hsl literal found');
  assert.equal(/\btransition\s*:/i.test(css), false, 'static transition found');
});

test('87-plan-board-upgrade.css and milestones.css obey CSS token, zero-literal, zero-static-transition, and <= 800 line rules', () => {
  for (const rel of [
    'src/styles/components/87-plan-board-upgrade.css',
    'src/views/plan/milestones.css',
  ]) {
    const css = readFileSync(join(ROOT, rel), 'utf8');
    const lines = css.split(/\r?\n/).length;
    assert.ok(lines <= 800, `${rel} has ${lines} lines`);
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${rel}: hex literal found`);
    assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, `${rel}: rgb/hsl literal found`);
    assert.equal(/\btransition\s*:/i.test(css), false, `${rel}: static transition found`);
  }
});
