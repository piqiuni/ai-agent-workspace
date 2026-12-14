import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanWorkbench } from '../../src/views/plan/workbench/PlanWorkbench';
import { useWorkbenchReturn } from '../../src/views/plan/workbench/useWorkbenchReturn';
import { PlanView, type PlanInitialData } from '../../src/views/plan/PlanView';
import { initLocale } from '../../src/i18n/store';
import '../../src/i18n/pmCatalogs';
import type { WorkItem } from '../../src/lib/api';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
const items = Array.from({ length: 30 }, (_, index): WorkItem => ({
  id: String(index), ref: `MD-${index}`, title: `Task ${index}`,
  status: index < 10 ? 'review' : 'ready', type: 'task', priority: 'p2',
  phase: null, ownerFiles: [], dependsOn: [], parentRef: null, githubIssue: null,
  dod: [], body: '', updatedAt: index,
}));
function Fixture() {
  const [detail, setDetail] = React.useState(false);
  return detail ? <button type="button" onClick={() => setDetail(false)}>Back</button> :
    <Workbench open={() => setDetail(true)} />;
}
function Workbench({ open }: { open: () => void }) {
  const canvas = React.useRef<HTMLDivElement>(null);
  useWorkbenchReturn(canvas, 'fixture', 'project', 'overview', false);
  return <div ref={canvas} className="plan-canvas" style={{ height: '95vh', padding: 12 }}>
    <PlanWorkbench projectId="project" tracker="markdown" items={items} runs={[]}
      onSelect={open} onCreate={open} onDocs={open} />
  </div>;
}
const initialData: PlanInitialData = {
  config: { userId: 'fixture', projectId: 'project', mode: 'markdown', mdRoot: '.sovrel',
    roadmapPath: 'docs/roadmap.md', githubRepo: null, githubProjectNumber: null,
    branchTemplate: 'feat/{id}', worktreeRoot: null, createdAt: 1, updatedAt: 1 },
  capabilities: { markdown: { available: true, mdRoot: '.sovrel', hasRoadmap: false },
    github: { available: false, version: null, supportsSubIssues: false, authenticated: false,
      login: null, scopes: [], missingScopes: [], remediationCommand: null, warning: null } },
  items: [], conflicts: [], phases: [], docs: [],
};
function FullFixture() {
  const [opened, setOpened] = React.useState('');
  return <><output data-testid="opened">{opened}</output><PlanView userId="fixture"
    initialData={initialData} logicalProjects={[{ id: 'project', name: 'Example', createdAt: 1, updatedAt: 1 }]}
    onOpenInbox={() => setOpened('approvals')} onSelectActivity={setOpened} /></>;
}
createRoot(document.getElementById('root')!).render(
  new URLSearchParams(location.search).has('full') ? <FullFixture /> : <Fixture />);
