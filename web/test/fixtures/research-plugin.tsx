import * as React from 'react';
import { createRoot } from 'react-dom/client';
import ProjectExtensions from '../../src/views/plan/projectExtensions/ProjectExtensions';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
function Fixture() {
  const [projectId, setProjectId] = React.useState('research');
  return <main style={{ padding: 16 }}>
    <button onClick={() => setProjectId(projectId === 'research' ? 'ordinary' : 'research')}>Switch project</button>
    <ProjectExtensions userId="fixture" projectId={projectId} />
    <ProjectExtensions userId="fixture" projectId={projectId} slotOnly />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
