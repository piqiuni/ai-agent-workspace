import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanMilestonesTab } from '../../src/views/plan/PlanMilestonesTab';
import { initLocale } from '../../src/i18n/store';
import type { ProjectMilestoneView } from '../../src/lib/api/types/pmMilestones';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
import '../../src/views/plan/milestones.css';

initLocale();
const view: ProjectMilestoneView = { projectId: 'project', sampledAt: '2026-12-15T00:00:00Z',
  timeZone: 'America/New_York', next: 'milestone:delivery', diagnostics: [], unscheduled: [], nodes: [{
    projectId: 'project', kind: 'milestone', id: 'delivery', ref: 'milestone:delivery',
    path: 'docs/milestones.md', line: 3, title: 'Local project delivery', scope: ['Offline project workflow'],
    startDate: '2026-12-01', dueDate: '2026-12-12', taskRefs: [], dependsOn: [], phaseRefs: [],
    deliverables: ['docs/review.md'], evidence: [], acceptance: [{ text: 'Review the delivery evidence', checked: false }],
    state: 'blocked', scheduling: 'overdue', total: 2, active: 1, done: 0, cancelled: 1, blocked: 1,
    items: [{ id: 'MD-001', ref: 'MD-001', title: 'Inspect project changes', status: 'blocked', type: 'task',
      phase: null, priority: null, ownerFiles: [], dependsOn: [], parentRef: null, githubIssue: null,
      dod: [], body: '', updatedAt: 1 }],
    diagnostics: [{ code: 'evidence_missing', path: 'docs/review.md', ref: null, detail: 'docs/review.md' }],
  }] };
createRoot(document.getElementById('root')!).render(<main style={{ padding: 16, maxWidth: 1000, margin: 'auto' }}>
  <PlanMilestonesTab projectId="project" mode="markdown" initialData={view} />
</main>);
