import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ProjectAutomation } from '../../src/views/plan/automation/ProjectAutomation';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
initLocale();
createRoot(document.getElementById('root')!).render(<ProjectAutomation projectId="project-a" userId="user-a" />);
