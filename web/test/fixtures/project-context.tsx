import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ProjectContext } from '../../src/views/plan/context/ProjectContext';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
initLocale();
createRoot(document.getElementById('root')!).render(<ProjectContext projectId="project" />);
