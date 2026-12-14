import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { PlanReviewsTab } from '../../src/views/plan/PlanReviewsTab';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';
initLocale();
createRoot(document.getElementById('root')!).render(<PlanReviewsTab projectId="project-a" />);
