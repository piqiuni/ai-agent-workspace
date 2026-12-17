import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { UserInputRequestPanel } from '../../src/components/UserInputRequestPanel';
import { initLocale } from '../../src/i18n/store';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();

createRoot(document.getElementById('root')!).render(
  <main style={{ padding: 16, maxWidth: 900 }}>
    <UserInputRequestPanel hostId="host-a" sessionId="thread-a" />
  </main>,
);
