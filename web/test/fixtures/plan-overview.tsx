import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanView } from '../../src/views/plan/PlanView';
import { PmConsoleLayer } from '../../src/views/console/PmConsoleLayer';
import type { LogicalProject } from '../../src/lib/api';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
const projects = [{ id: 'project', name: 'Project', workspaces: [
  { id: 'workspace', projectId: 'project', hostId: 'local', cwd: '/project', kind: 'primary' },
] }] as LogicalProject[];
createRoot(document.getElementById('root')!).render(<>
  <PlanView userId="fixture" logicalProjects={projects} />
  <PmConsoleLayer userId="fixture" logicalProjects={projects} workspaces={projects[0]!.workspaces} />
</>);
