import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanOkr } from '../../src/views/plan/okr/PlanOkr';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
import '../../src/views/plan/okr/okr.css';

initLocale();
function Fixture() {
  const [projects, setProjects] = React.useState([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
  const [selected, setSelected] = React.useState('');
  return <main style={{ padding: 16, maxWidth: 1000, margin: 'auto' }}>
    <button data-testid="revoke-project" onClick={() => setProjects([{ id: 'a', name: 'Alpha' }])}>Revoke Beta</button>
    <output data-testid="selected-task">{selected}</output>
    <PlanOkr userId="user" projects={projects} onSelectItem={(id, item) => setSelected(`${id}/${item.ref}`)} />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
