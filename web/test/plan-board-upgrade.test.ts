import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { setLocale } from '../src/i18n/store';
import { pm as enPm } from '../src/i18n/locales/en-US/pm';
import { pm as zhPm } from '../src/i18n/locales/zh-CN/pm';
import { milestones as enMilestones } from '../src/i18n/locales/en-US/milestones';
import { milestones as zhMilestones } from '../src/i18n/locales/zh-CN/milestones';
import type { PhaseSummary, ProjectPmConfig, WorkItem } from '../src/lib/api';
import type { PmRunView } from '../src/lib/api/types/pmRuns';
import type { PlanningSummary, ProjectMilestoneView } from '../src/lib/api/types/pmMilestones';
import {
  computeMilestoneProgress,
  computePlanProgressStats,
  extractItemLinkSignal,
  extractMilestoneOptions,
  filterPlanItems,
  getQuickNextStatus,
  latestRunByItemRef,
  runStateTone,
} from '../src/views/plan/planProgressStats';

Object.assign(globalThis, { React });
const { PlanProgressBar } = await import('../src/views/plan/PlanProgressBar');
const { PlanBoardTab } = await import('../src/views/plan/PlanBoardTab');
const { PlanOverview } = await import('../src/views/plan/PlanOverview');
const { PlanMilestonesTab } = await import('../src/views/plan/PlanMilestonesTab');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const sampleConfig: ProjectPmConfig = {
  userId: 'u1',
  projectId: 'proj-1',
  mode: 'github',
  mdRoot: '.sovrel',
  roadmapPath: 'docs/roadmap.md',
  githubRepo: 'piqiuni/ai-agent-workspace',
  githubProjectNumber: 7,
  branchTemplate: 'feat/issue-{id}',
  worktreeRoot: null,
  createdAt: 1,
  updatedAt: 1,
};

const now = Date.now();
const sampleItems: WorkItem[] = [
  {
    id: 'GH-101',
    ref: 'GH-101',
    title: 'Add top KPI summary bar',
    type: 'feature',
    phase: 'M6.1',
    status: 'done',
    priority: 'p0',
    ownerFiles: ['web/src/views/plan/PlanProgressBar.tsx'],
    dependsOn: [],
    parentRef: null,
    githubIssue: '#101',
    labels: ['ui', 'plan', 'kpi', 'extra-tag'],
    externalUrl: 'https://github.com/piqiuni/ai-agent-workspace/pull/615',
    dod: [{ text: 'Render completion bar', checked: true }],
    body: '',
    updatedAt: now - 120_000,
  },
  {
    id: 'GH-102',
    ref: 'GH-102',
    title: 'Upgrade Kanban card density',
    type: 'feature',
    phase: 'M6.1',
    status: 'in_progress',
    priority: 'p1',
    ownerFiles: ['web/src/views/plan/PlanBoardTab.tsx'],
    dependsOn: [],
    parentRef: null,
    githubIssue: '#102',
    labels: ['kanban'],
    dod: [],
    body: '',
    updatedAt: now - 300_000,
  },
  {
    id: 'GH-103',
    ref: 'GH-103',
    title: 'Resolve milestone blocker',
    type: 'bug',
    phase: 'M6.2',
    status: 'blocked',
    priority: 'p0',
    ownerFiles: [],
    dependsOn: ['GH-102'],
    parentRef: null,
    githubIssue: '#103',
    milestoneRef: 'M6.2',
    dod: [],
    body: '',
    updatedAt: now - 600_000,
  },
  {
    id: 'GH-104',
    ref: 'GH-104',
    title: 'Deprecated idea',
    type: 'chore',
    phase: 'M6.2',
    status: 'cancelled',
    priority: 'p3',
    ownerFiles: [],
    dependsOn: [],
    parentRef: null,
    githubIssue: null,
    dod: [],
    body: '',
    updatedAt: now - 900_000,
  },
];

const sampleRuns: PmRunView[] = [
  {
    id: 'run-old',
    projectId: 'proj-1',
    nativeRef: 'GH-102',
    canonicalRef: null,
    trackerInstanceId: null,
    originResolution: 'resolved',
    operationId: 'op-1',
    role: 'worktree',
    workspaceId: 'ws-1',
    taskWorkspaceId: 'tw-1',
    hostId: 'local',
    provider: 'codex',
    sessionId: 's1',
    branch: 'feat/old-branch',
    worktreePath: null,
    createdAt: 100,
    startedAt: 100,
    endedAt: 150,
    state: 'failed',
    revision: 1,
    source: 'run',
    availability: 'reachable',
    worktreeValidity: 'valid',
    workspaceValidity: 'valid',
  },
  {
    id: 'run-new',
    projectId: 'proj-1',
    nativeRef: 'GH-102',
    canonicalRef: null,
    trackerInstanceId: null,
    originResolution: 'resolved',
    operationId: 'op-2',
    role: 'worktree',
    workspaceId: 'ws-1',
    taskWorkspaceId: 'tw-1',
    hostId: 'local',
    provider: 'codex',
    sessionId: 's2',
    branch: 'feat/issue-614-plan-board',
    worktreePath: null,
    createdAt: 200,
    startedAt: 200,
    endedAt: null,
    state: 'running',
    revision: 2,
    source: 'run',
    availability: 'reachable',
    worktreeValidity: 'valid',
    workspaceValidity: 'valid',
  },
];

const samplePhases: PhaseSummary[] = [
  {
    id: 'M6.1',
    title: 'Phase M6.1: Plan Upgrade',
    milestoneNumber: 1,
    total: 2,
    done: 1,
    inProgress: 1,
    ready: 0,
    blocked: 0,
    items: sampleItems.slice(0, 2),
  },
  {
    id: 'M6.2',
    title: 'Phase M6.2: Reliability',
    milestoneNumber: 2,
    total: 1,
    done: 0,
    inProgress: 0,
    ready: 0,
    blocked: 1,
    items: [sampleItems[2]!],
  },
];

test('computePlanProgressStats computes totals, completion rate excluding cancelled, and run signals', () => {
  const stats = computePlanProgressStats(sampleItems, sampleRuns, sampleConfig);
  assert.equal(stats.total, 4);
  assert.equal(stats.activeTotal, 3);
  assert.equal(stats.done, 1);
  assert.equal(stats.inProgress, 1);
  assert.equal(stats.blocked, 1);
  assert.equal(stats.cancelled, 1);
  assert.equal(stats.remaining, 2);
  assert.equal(stats.completionRate, 33);
  assert.equal(stats.githubLinkedCount, 4);
  assert.equal(stats.activeRunCount, 1);

  const empty = computePlanProgressStats([], [], null);
  assert.equal(empty.total, 0);
  assert.equal(empty.completionRate, 0);
  assert.equal(empty.remaining, 0);
});

test('extractMilestoneOptions, filterPlanItems, latestRunByItemRef, link signals, and quick status transitions work cleanly', () => {
  assert.deepEqual(extractMilestoneOptions(sampleItems, samplePhases), ['M6.1', 'M6.2']);
  assert.deepEqual(
    filterPlanItems(sampleItems, { status: 'blocked', priority: 'p0', phase: 'M6.2' }).map((i) => i.ref),
    ['GH-103'],
  );
  assert.deepEqual(
    filterPlanItems(sampleItems, { status: '', priority: '', phase: '', search: 'kanban' }).map((i) => i.ref),
    ['GH-102'],
  );

  const runMap = latestRunByItemRef(sampleRuns);
  assert.equal(runMap.get('GH-102')?.id, 'run-new');
  assert.equal(runStateTone('running'), 'accent');
  assert.equal(runStateTone('completed'), 'ok');
  assert.equal(runStateTone('failed'), 'danger');
  assert.equal(runStateTone('waiting_approval'), 'warn');

  assert.deepEqual(extractItemLinkSignal(sampleItems[0]!, null), { prNumber: '615', branch: null });
  assert.deepEqual(extractItemLinkSignal(sampleItems[1]!, runMap.get('GH-102')!), {
    prNumber: null,
    branch: 'feat/issue-614-plan-board',
  });

  assert.equal(getQuickNextStatus('inbox'), 'ready');
  assert.equal(getQuickNextStatus('backlog'), 'ready');
  assert.equal(getQuickNextStatus('ready'), 'in_progress');
  assert.equal(getQuickNextStatus('in_progress'), 'review');
  assert.equal(getQuickNextStatus('review'), 'done');
  assert.equal(getQuickNextStatus('blocked'), 'in_progress');
  assert.equal(getQuickNextStatus('done'), null);
  assert.equal(getQuickNextStatus('cancelled'), null);
});

test('PlanProgressBar renders KPI tiles, completion bar, linked GitHub source, and quick filters in en-US and zh-CN', () => {
  for (const locale of ['en-US', 'zh-CN'] as const) {
    setLocale(locale);
    const html = renderToStaticMarkup(
      React.createElement(PlanProgressBar, {
        items: sampleItems,
        phases: samplePhases,
        runs: sampleRuns,
        config: sampleConfig,
        capabilities: null,
        statusFilter: 'blocked',
        priorityFilter: 'p0',
        phaseFilter: 'M6.2',
        onStatusFilterChange: () => {},
        onPriorityFilterChange: () => {},
        onPhaseFilterChange: () => {},
        onClearFilters: () => {},
        onOpenSettings: () => {},
        onRefresh: () => {},
        onOpenBoard: () => {},
        showBoardJump: true,
      }),
    );
    assert.match(html, /data-testid="plan-progress-bar"/);
    assert.match(html, /piqiuni\/ai-agent-workspace/);
    assert.match(html, /Project #7/);
    assert.match(html, /role="progressbar"[^>]*aria-valuenow="33"/);
    assert.match(html, /data-kpi-filter="blocked"[^>]*aria-pressed="true"/);
    assert.match(html, /data-testid="plan-kpi-clear-filters"/);
    assert.doesNotMatch(html, /⟦/);
  }
});

test('PlanBoardTab renders high-density cards with PR/run pills, overflow labels, quick transitions, focused filter, and empty guide', () => {
  setLocale('en-US');
  const html = renderToStaticMarkup(
    React.createElement(PlanBoardTab, {
      projectId: 'proj-1',
      items: sampleItems,
      conflicts: [],
      phases: ['M6.1', 'M6.2'],
      runs: sampleRuns,
      config: sampleConfig,
      onCreateItem: async () => {},
      onUpdateStatus: async () => {},
      onToggleDod: async () => {},
      onSelectItem: () => {},
      onStartWorkItem: () => {},
    }),
  );
  assert.match(html, /data-plan-card="GH-101"/);
  assert.match(html, /data-plan-card-pr="615"/);
  assert.match(html, /PR #615/);
  assert.match(html, /\+1/);
  assert.match(html, /data-plan-card-run="running"/);
  assert.match(html, /data-plan-quick-next="GH-102"/);
  assert.match(html, /data-plan-card-updated="GH-101"/);

  const focusedHtml = renderToStaticMarkup(
    React.createElement(PlanBoardTab, {
      projectId: 'proj-1',
      items: sampleItems,
      conflicts: [],
      phases: ['M6.1', 'M6.2'],
      runs: sampleRuns,
      config: sampleConfig,
      statusFilter: 'blocked',
      onCreateItem: async () => {},
      onUpdateStatus: async () => {},
      onToggleDod: async () => {},
    }),
  );
  assert.match(focusedHtml, /data-testid="plan-board-status-chip"/);
  assert.match(focusedHtml, /data-plan-col="blocked"/);
  assert.doesNotMatch(focusedHtml, /data-plan-col="ready"/);

  const emptyHtml = renderToStaticMarkup(
    React.createElement(PlanBoardTab, {
      projectId: 'proj-1',
      items: [],
      conflicts: [],
      phases: [],
      onCreateItem: async () => {},
      onUpdateStatus: async () => {},
      onToggleDod: async () => {},
      onOpenSettings: () => {},
      onOpenIntake: () => {},
    }),
  );
  assert.match(emptyHtml, /data-testid="plan-board-empty-guide"/);
  assert.match(emptyHtml, /Create First Task/);
  assert.match(emptyHtml, /Link GitHub Repo/);
});

test('PlanOverview surfaces linked GitHub issues/progress when populated and renders actionable empty guide with 0 overview rows when empty', () => {
  setLocale('en-US');
  const populated = renderToStaticMarkup(
    React.createElement(PlanOverview, {
      projectId: 'proj-1',
      tracker: 'github:piqiuni/ai-agent-workspace',
      config: sampleConfig,
      items: sampleItems,
      phases: samplePhases,
      docs: [],
      runs: sampleRuns,
      onSelect: () => {},
      onDocs: () => {},
    }),
  );
  assert.match(populated, /Linked Issues &amp; Work Items/);
  assert.match(populated, /#101/);
  assert.match(populated, /1 Blocked/);

  const empty = renderToStaticMarkup(
    React.createElement(PlanOverview, {
      projectId: 'proj-1',
      tracker: 'markdown',
      config: null,
      items: [],
      phases: [],
      docs: [],
      runs: [],
      onSelect: () => {},
      onDocs: () => {},
      onCreateFirst: () => {},
      onOpenSettings: () => {},
      onRefresh: () => {},
    }),
  );
  assert.match(empty, /data-testid="plan-overview-empty-guide"/);
  assert.doesNotMatch(empty, /class="plan-overview-row"/);
  assert.match(empty, /Create First Task/);
  assert.match(empty, /Link GitHub Repo/);
});

test('PlanMilestonesTab renders progress bars, done vs remaining counts, and blocked highlights across locales', () => {
  const node: PlanningSummary = {
    projectId: 'proj-1',
    kind: 'milestone',
    id: 'M6',
    ref: 'milestone:M6',
    path: 'docs/milestones.md',
    line: 5,
    title: 'M6 Desktop Polish',
    scope: ['Kanban + Milestones'],
    startDate: '2026-12-01',
    dueDate: '2026-12-30',
    taskRefs: [],
    dependsOn: [],
    phaseRefs: [],
    deliverables: ['docs/spec.md'],
    evidence: [],
    acceptance: [{ text: 'Verify WCAG AA contrast', checked: false }],
    state: 'blocked',
    scheduling: 'scheduled',
    total: 4,
    active: 3,
    done: 2,
    cancelled: 1,
    blocked: 1,
    items: [sampleItems[0]!, sampleItems[2]!],
    diagnostics: [],
  };
  const metrics = computeMilestoneProgress(node);
  assert.equal(metrics.activeTotal, 3);
  assert.equal(metrics.done, 2);
  assert.equal(metrics.remaining, 1);
  assert.equal(metrics.blocked, 1);
  assert.equal(metrics.completionRate, 67);
  assert.equal(metrics.hasBlocked, true);

  const view: ProjectMilestoneView = {
    projectId: 'proj-1',
    sampledAt: '2026-12-26T00:00:00Z',
    timeZone: 'UTC',
    nodes: [node],
    unscheduled: [],
    next: 'milestone:M6',
    diagnostics: [],
  };

  for (const locale of ['en-US', 'zh-CN'] as const) {
    setLocale(locale);
    const html = renderToStaticMarkup(
      React.createElement(PlanMilestonesTab, {
        projectId: 'proj-1',
        mode: 'markdown',
        initialData: view,
      }),
    );
    assert.match(html, /role="progressbar"[^>]*aria-valuenow="67"/);
    assert.match(html, /pm-milestones__node--blocked/);
    assert.match(html, /pm-milestones__item--blocked/);
    assert.match(html, /data-milestone-blocked="M6"/);
    assert.doesNotMatch(html, /⟦/);
  }
});

test('pm and milestones i18n catalogs maintain exact en-US / zh-CN key parity', () => {
  assert.deepEqual(Object.keys(enPm).sort(), Object.keys(zhPm).sort());
  assert.deepEqual(Object.keys(enMilestones).sort(), Object.keys(zhMilestones).sort());
});

test('all 8 theme skins meet WCAG AA >= 4.5:1 contrast for plan text tokens in both dark and light modes', () => {
  const themeCss = readFileSync(join(ROOT, 'src/styles/theme.css'), 'utf8');
  const skinsCss = readFileSync(join(ROOT, 'src/styles/skins.css'), 'utf8');

  const parseVars = (block: string): Record<string, string> => {
    const vars: Record<string, string> = {};
    for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars[match[1]!] = match[2]!.trim();
    }
    return vars;
  };

  const baseDark = parseVars(themeCss.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? '');
  const baseLight = {
    ...baseDark,
    ...parseVars(themeCss.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/)?.[1] ?? ''),
  };

  const luminance = (hex: string): number => {
    const match = hex.match(/^#([0-9a-f]{6})$/i);
    assert.ok(match, `expected 6-digit hex, got ${hex}`);
    const [r, g, b] = [0, 2, 4].map((offset) => {
      const c = Number.parseInt(match[1]!.slice(offset, offset + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
  };

  const ratio = (fg: string, bg: string) => {
    const a = luminance(fg);
    const b = luminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };

  const skins = [
    'sovrel-cyan',
    'obsidian-slate',
    'graphite-mono',
    'warm-paper',
    'nordic-frost',
    'emerald-forest',
    'rose-pine',
    'tokyo-night',
  ];

  for (const skin of skins) {
    for (const mode of ['dark', 'light'] as const) {
      const base = mode === 'dark' ? baseDark : baseLight;
      const selector =
        skin === 'sovrel-cyan'
          ? null
          : mode === 'dark'
            ? new RegExp(`:root\\[data-skin="${skin}"\\]\\s*\\{([\\s\\S]*?)\\}`)
            : new RegExp(`:root\\[data-theme="light"\\]\\[data-skin="${skin}"\\]\\s*\\{([\\s\\S]*?)\\}`);
      const override = selector ? parseVars(skinsCss.match(selector)?.[1] ?? '') : {};
      const tokens = { ...base, ...override };

      for (const bgKey of ['--bg', '--surface-raised'] as const) {
        for (const fgKey of ['--text', '--text-soft', '--muted', '--accent-text'] as const) {
          const r = ratio(tokens[fgKey]!, tokens[bgKey]!);
          assert.ok(
            r >= 4.5,
            `${skin} (${mode}) ${fgKey} (${tokens[fgKey]}) on ${bgKey} (${tokens[bgKey]}) = ${r.toFixed(2)}:1 < 4.5`,
          );
        }
      }
    }
  }
});
