import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  LogicalProject,
  OwnerFileConflict,
  TaskWorkspace,
  WorkItem,
  WorkItemBinding,
} from '../src/lib/api';

// Allow TSX modules compiled with classic or mixed JSX helpers to SSR cleanly in Node.
Object.assign(globalThis, { React });

const {
  parseIssueDraftBlocks,
  parsePlainTextIssueDraft,
  parseDeliveryReceiptBlocks,
  formatDeliveryReceiptComment,
} = await import('../src/views/plan/issueDraftParser');
const {
  extractWorkItemRefFromTags,
  resolveProjectForWorkspace,
} = await import('../src/views/console/usePmConsoleCoupling');
const { IssueIntakeModal } = await import('../src/views/plan/IssueIntakeModal');
const { IssueStartWorkModal } = await import('../src/views/plan/IssueStartWorkModal');
const { IssueDetailPane } = await import('../src/views/plan/IssueDetailPane');
const { TaskWorkspaceList } = await import('../src/views/workspace/TaskWorkspaceList');
const { PlanView } = await import('../src/views/plan/PlanView');
const { PromoteToGitHubDialog } = await import('../src/views/plan/PromoteToGitHubDialog');

const SAMPLE_ITEM: WorkItem = {
  id: 'md-001',
  ref: 'MD-001',
  title: 'Couple WorkItem detail pane with TaskWorkspace',
  type: 'feature',
  phase: 'M5.4',
  status: 'ready',
  priority: 'p1',
  ownerFiles: ['web/src/views/plan/**', 'web/src/views/workspace/TaskWorkspaceList.tsx'],
  dependsOn: [],
  parentRef: null,
  githubIssue: null,
  dod: [
    { text: 'DoD checkbox toggles work', checked: true },
    { text: 'Delivery receipt appends structured comment', checked: false },
  ],
  body: 'Implement secondary detail pane and worktree coupling.',
  updatedAt: 1700000000000,
};

const SAMPLE_CONFLICTS: OwnerFileConflict[] = [
  {
    leftRef: 'MD-001',
    leftTitle: SAMPLE_ITEM.title,
    rightRef: 'MD-002',
    rightTitle: 'Refactor TaskWorkspace rail',
    leftPattern: 'web/src/views/workspace/TaskWorkspaceList.tsx',
    rightPattern: 'web/src/views/workspace/**',
    reason: 'glob',
  },
];

const SAMPLE_BINDING: WorkItemBinding = {
  id: 'bind-1',
  userId: 'user-1',
  projectId: 'proj-1',
  workItemRef: 'MD-001',
  role: 'worktree',
  taskWorkspaceId: 'tw-1',
  hostId: 'host-local',
  sessionId: null,
  provider: 'codex',
  externalRef: null,
  branch: 'feat/md-001-coupling',
  worktreePath: 'C:/repo/.worktrees/md-001',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
};

test('parseIssueDraftBlocks parses fenced sovrel-issue-draft metadata, dod, and body', () => {
  const reply = [
    'Here is the structured issue draft:',
    '',
    '```sovrel-issue-draft',
    'title: Implement Worktree Coupling',
    'type: feature',
    'phase: M5.4',
    'priority: p0',
    'ownerFiles: [web/src/views/plan/**, server/src/pm/promote.ts]',
    'dependsOn:',
    '  - MD-001',
    '---',
    '## Scope',
    'Connect intake modal and secondary DoD pane.',
    '',
    '- [ ] Render conflict alert',
    '- [x] Keep CLI prompt copy-only',
    '```',
  ].join('\n');

  const drafts = parseIssueDraftBlocks(reply);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].title, 'Implement Worktree Coupling');
  assert.equal(drafts[0].type, 'feature');
  assert.equal(drafts[0].phase, 'M5.4');
  assert.equal(drafts[0].priority, 'p0');
  assert.deepEqual(drafts[0].ownerFiles, [
    'web/src/views/plan/**',
    'server/src/pm/promote.ts',
  ]);
  assert.deepEqual(drafts[0].dependsOn, ['MD-001']);
  assert.equal(drafts[0].dod.length, 2);
  assert.equal(drafts[0].dod[0].checked, false);
  assert.equal(drafts[0].dod[1].checked, true);

  const plain = parsePlainTextIssueDraft('# Quick fallback item\n\n- [ ] Check A');
  assert.ok(plain);
  assert.equal(plain.title, 'Quick fallback item');
  assert.equal(plain.dod.length, 1);
});

test('formatDeliveryReceiptComment & parseDeliveryReceiptBlocks round-trip cleanly', () => {
  const markdown = formatDeliveryReceiptComment({
    status: 'done',
    branch: 'feat/md-001-coupling',
    checks: ['npm run typecheck', 'npx tsx --test web/test/pm-workspace-coupling.test.ts'],
    files: ['web/src/views/plan/IssueDetailPane.tsx'],
    summary: 'Added DoD toggles and receipt writeback.',
  });
  assert.ok(markdown.includes('### Delivery Receipt'));
  const parsed = parseDeliveryReceiptBlocks(markdown);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].status, 'done');
  assert.equal(parsed[0].branch, 'feat/md-001-coupling');
  assert.equal(parsed[0].checks.length, 2);
  assert.equal(parsed[0].files?.length, 1);
  assert.equal(parsed[0].summary, 'Added DoD toggles and receipt writeback.');
});

test('extractWorkItemRefFromTags & resolveProjectForWorkspace normalize tags and Windows paths', () => {
  assert.equal(extractWorkItemRefFromTags(['pm', 'md-007']), 'MD-007');
  assert.equal(extractWorkItemRefFromTags(['pm', '#225']), '#225');
  assert.equal(extractWorkItemRefFromTags(['#225']), null);
  assert.equal(extractWorkItemRefFromTags(['feature', 'ui']), null);

  const projects: LogicalProject[] = [
    {
      id: 'proj-alpha',
      userId: 'user-1',
      name: 'Alpha',
      createdAt: 1,
      updatedAt: 1,
      workspaces: [
        {
          id: 'ws-1',
          userId: 'user-1',
          projectId: 'proj-alpha',
          hostId: 'host-local',
          cwd: 'C:\\Projects\\Alpha\\',
          name: 'Alpha',
          kind: 'primary',
          parentWorkspaceId: null,
          branch: 'main',
          gitDirty: false,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    },
  ];
  const found = resolveProjectForWorkspace(projects, [], {
    projectCwd: 'c:/projects/alpha',
    hostId: 'host-local',
  });
  assert.equal(found?.id, 'proj-alpha');
});

test('SSR renders IntakeModal, StartWorkModal, IssueDetailPane, TaskWorkspaceList PM badge, and PlanView intake button', () => {
  const intakeHtml = renderToStaticMarkup(
    React.createElement(IssueIntakeModal, {
      projectId: 'proj-1',
      projectName: 'Sovrel',
      initialDraftText: '```sovrel-issue-draft\ntitle: Parsed Draft Card\n---\nBody\n```',
      phases: ['M5.4', 'M5.5'],
      onClose: () => {},
      onCreated: () => {},
    }),
  );
  assert.ok(intakeHtml.includes('data-testid="issue-intake-modal"'));
  assert.ok(intakeHtml.includes('Parsed Draft Card'));
  assert.ok(intakeHtml.includes('data-testid="intake-confirm-preview"'));

  const startHtml = renderToStaticMarkup(
    React.createElement(IssueStartWorkModal, {
      projectId: 'proj-1',
      item: SAMPLE_ITEM,
      conflicts: SAMPLE_CONFLICTS,
      onClose: () => {},
      onStarted: () => {},
    }),
  );
  assert.ok(startHtml.includes('data-testid="issue-start-work-modal"'));
  assert.ok(startHtml.includes('data-testid="start-work-conflict-warn"'));
  assert.ok(startHtml.includes('MD-002'));
  assert.ok(startHtml.includes('data-testid="start-work-mode-worktree"'));
  assert.ok(startHtml.includes('data-testid="start-work-mode-primary"'));

  const detailHtml = renderToStaticMarkup(
    React.createElement(IssueDetailPane, {
      projectId: 'proj-1',
      workItemRef: 'MD-001',
      initialItem: SAMPLE_ITEM,
      initialBindings: [SAMPLE_BINDING],
      onClose: () => {},
      onStartWork: () => {},
    }),
  );
  assert.ok(detailHtml.includes('data-testid="issue-detail-pane"'));
  assert.ok(detailHtml.includes('DoD checkbox toggles work'));
  assert.ok(detailHtml.includes('feat/md-001-coupling'));
  assert.ok(detailHtml.includes('data-testid="detail-toggle-receipt-btn"'));

  const tw: TaskWorkspace = {
    id: 'tw-1',
    userId: 'user-1',
    hostId: 'host-local',
    projectCwd: 'C:/Projects/Alpha',
    title: 'MD-001 Couple WorkItem detail pane',
    branchName: 'feat/md-001-coupling',
    worktreePath: 'C:/Projects/Alpha/.worktrees/md-001',
    tags: ['pm', 'MD-001', 'ui'],
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 1,
    sessions: [],
  };
  const twHtml = renderToStaticMarkup(
    React.createElement(TaskWorkspaceList, {
      listKey: 'host-local::alpha',
      items: [tw],
      selectedWorkspaceKey: null,
    }),
  );
  assert.ok(twHtml.includes('data-pm-work-item-ref="MD-001"'));
  const badgeIdx = twHtml.indexOf('class="task-ws-item__pm-badge"');
  const mainCloseIdx = twHtml.indexOf('</button>');
  assert.ok(badgeIdx > mainCloseIdx, 'PM badge button must not be nested inside main button');

  const planHtml = renderToStaticMarkup(
    React.createElement(PlanView, {
      logicalProjects: [],
      initialData: {
        config: {
          userId: 'user-1',
          projectId: 'proj-1',
          mode: 'markdown',
          mdRoot: '.sovrel/issues',
          roadmapPath: 'docs/roadmap.md',
          githubRepo: null,
          githubProjectNumber: null,
          branchTemplate: 'feat/{ref}-{slug}',
          worktreeRoot: null,
          createdAt: 1,
          updatedAt: 1,
        },
        capabilities: {
          markdown: { available: true, mdRoot: '.sovrel/issues', hasRoadmap: true },
          github: {
            available: false,
            version: null,
            supportsSubIssues: false,
            authenticated: false,
            login: null,
            scopes: [],
            missingScopes: [],
            remediationCommand: null,
            warning: null,
          },
        },
        items: [SAMPLE_ITEM],
        conflicts: SAMPLE_CONFLICTS,
        phases: [],
        docs: [],
      },
    }),
  );
  assert.ok(planHtml.includes('data-testid="plan-intake-btn"'));
  assert.ok(planHtml.includes('data-testid="plan-promote-btn"'));

  const promoteHtml = renderToStaticMarkup(
    React.createElement(PromoteToGitHubDialog, {
      projectId: 'proj-1',
      githubRepo: 'acme/demo',
      phases: ['M5.4'],
      initialPromotePreview: {
        dryRun: true,
        githubRepo: 'acme/demo',
        phase: 'M5.4',
        milestone: 'M5.4',
        items: [
          {
            ref: 'MD-001',
            title: 'Couple WorkItem detail pane',
            phase: 'M5.4',
            action: 'would_create',
          },
          {
            ref: 'MD-002',
            title: 'Already mapped item',
            phase: 'M5.4',
            action: 'skipped_mapped',
            githubIssue: '#99',
          },
        ],
        createdCount: 0,
        skippedCount: 1,
        failedCount: 0,
      },
      onClose: () => {},
    }),
  );
  assert.ok(promoteHtml.includes('data-testid="promote-dialog"'));
  assert.ok(promoteHtml.includes('data-testid="promote-preview-list"'));
  assert.ok(promoteHtml.includes('#99'));
});

test('73-m5-plan-overlays.css follows token, zero-literal, zero-static-transition, and line limit rules', () => {
  const cssPath = path.resolve(
    process.cwd(),
    'web/src/styles/components/73-m5-plan-overlays.css',
  );
  const css = fs.readFileSync(cssPath, 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'hex literal found');
  assert.equal(/\b(?:rgb|hsl)a?\s*\(/i.test(css), false, 'rgb/hsl literal found');
  assert.equal(/\btransition\s*:/i.test(css), false, 'static transition found');
  assert.ok(css.split('\n').length <= 800, 'css file must stay <= 800 lines');
});
