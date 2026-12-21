import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { Host } from '../../src/lib/api';
import { initLocale } from '../../src/i18n/store';
import {
  refreshWorkspaceState,
  setWorkspaceStateAuthUser,
} from '../../src/lib/workspaceState';
import { ProjectImportDialog } from '../../src/views/ProjectImportDialog';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
setWorkspaceStateAuthUser('user-a');

declare global {
  interface Window {
    __projectImportFixture?: {
      refresh: () => Promise<void>;
    };
  }
}

const host: Host = {
  id: 'win',
  name: 'win',
  kind: 'local',
  enabled: true,
  status: 'online',
  lastSeenAt: Date.now(),
  error: null,
  serverVersion: '0.1.73',
};

window.__projectImportFixture = {
  refresh: async () => {
    await refreshWorkspaceState('ws-fresh');
  },
};

createRoot(document.getElementById('root')!).render(
  <main data-project-import-fixture>
    <ProjectImportDialog
      hosts={[host]}
      logicalProjects={[]}
      onClose={() => {}}
      onImported={() => {}}
    />
  </main>,
);
