import * as React from 'react';
import { createRoot } from 'react-dom/client';
import ProjectExtensions from '../../src/views/plan/projectExtensions/ProjectExtensions';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
createRoot(document.getElementById('root')!).render(<main style={{ padding: 16 }}>
  <ProjectExtensions userId="fixture" projectId="project" />
  <ProjectExtensions userId="fixture" projectId="project" slotOnly />
</main>);
