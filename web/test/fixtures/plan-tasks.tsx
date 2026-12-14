import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanTasks } from '../../src/views/plan/tasks/PlanTasks';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
function Fixture() {
  const [projects, setProjects] = React.useState([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
  const [user, setUser] = React.useState('alice');
  const [selected, setSelected] = React.useState('');
  return <main style={{ maxWidth: 1200, margin: 'auto', minWidth: 0 }}>
    <button data-testid="revoke-project" onClick={() => setProjects([{ id: 'a', name: 'Alpha' }])}>Revoke Beta</button>
    <button data-testid="switch-user" onClick={() => setUser('bob')}>Switch user</button>
    <output data-testid="selected-task">{selected}</output>
    <PlanTasks userId={user} projects={projects} onSelectItem={(id, item) => setSelected(`${id}/${item.ref}`)} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
