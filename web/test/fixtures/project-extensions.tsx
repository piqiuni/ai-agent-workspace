import * as React from 'react';
import { createRoot } from 'react-dom/client';
import ProjectExtensions from '../../src/views/plan/projectExtensions/ProjectExtensions';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
function Fixture() {
  const [userId, setUserId] = React.useState('fixture');
  React.useLayoutEffect(() => {
    if (userId === 'other') {
      document.documentElement.dataset.switchFrame = document.querySelector('main')!.textContent ?? '';
    }
  }, [userId]);
  return <main style={{ padding: 16 }}>
    <button onClick={() => setUserId('other')}>Switch user</button>
    <ProjectExtensions userId={userId} projectId="project" />
    <ProjectExtensions userId={userId} projectId="project" slotOnly />
  </main>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
