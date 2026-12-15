import * as React from 'react';
import { createRoot } from 'react-dom/client';
import '../../src/styles/theme.css';
import { PmConsoleLayer } from '../../src/views/console/PmConsoleLayer';

const projects = [{
  id: 'project',
  userId: 'user',
  name: 'Project',
  createdAt: 1,
  updatedAt: 1,
  workspaces: [],
}];

createRoot(document.getElementById('root')!).render(
  <PmConsoleLayer
    userId="user"
    logicalProjects={projects}
    workspaces={[]}
  />,
);
