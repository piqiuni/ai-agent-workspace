import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ProjectLayouts } from '../../src/views/shell/projectLayouts/ProjectLayouts';
import { IssueDetailPane } from '../../src/views/plan/IssueDetailPane';
import type { Host, LogicalProject, WorkItem } from '../../src/lib/api';
import type { PmRunView } from '../../src/lib/api/types/pmRuns';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
const project = { id: 'a', name: 'Alpha', workspaces: [
  { id: 'w', projectId: 'a', hostId: 'h', cwd: 'fixture', branch: 'main', kind: 'primary', parentWorkspaceId: null },
] } as LogicalProject;
const item = { id: 'MD-1', ref: 'MD-1', title: 'Requirements', body: 'Task body', status: 'ready', dod: [],
  priority: 'p1', ownerFiles: [], dependsOn: [], startDate: null, dueDate: null } as unknown as WorkItem;
const run = { id: 'r', projectId: 'a', nativeRef: 'MD-1', sessionId: 's', hostId: 'h' } as PmRunView;
function Fixture() {
  const [allowed, setAllowed] = React.useState(true);
  const [user, setUser] = React.useState('alice');
  const [detail, setDetail] = React.useState(false);
  return <main style={{ maxWidth: 1400, margin: 'auto', minWidth: 0 }}>
    <button data-testid="revoke" onClick={() => setAllowed(false)}>Revoke</button>
    <button data-testid="user" onClick={() => setUser('bob')}>User</button>
    <ProjectLayouts userId={user} project={allowed ? project : undefined}
      hosts={[{ id: 'h', kind: 'local' } as Host]} items={[item]} docs={[{ path: 'req.md', title: 'Requirements' }]}
      tracker="markdown" runs={[run]} onOpenTask={() => setDetail(true)} onOpenSession={() => {}} />
    {detail ? <IssueDetailPane userId={user} projectId="a" workItemRef="MD-1" initialItem={item}
      onClose={() => setDetail(false)} /> : null}
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
