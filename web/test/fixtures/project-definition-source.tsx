import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { LogicalProject } from '../../src/lib/api';
import { initLocale } from '../../src/i18n/store';
import { PlanView } from '../../src/views/plan/PlanView';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
const projects = [{
  id: 'project',
  name: 'Recovery Project',
  workspaces: [
    {
      id: 'workspace-a',
      projectId: 'project',
      hostId: 'local',
      cwd: '/project-a',
      kind: 'primary',
    },
    {
      id: 'workspace-b',
      projectId: 'project',
      hostId: 'remote',
      cwd: '/project-b',
      kind: 'worktree',
    },
  ],
}] as LogicalProject[];

createRoot(document.getElementById('root')!).render(
  <PlanView userId="fixture" logicalProjects={projects} />,
);
