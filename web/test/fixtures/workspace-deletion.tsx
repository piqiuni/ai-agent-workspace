import * as React from 'react';
import { createRoot } from 'react-dom/client';
import type { Host, PathMapping, Workspace } from '../../src/lib/api';
import { initLocale } from '../../src/i18n/store';
import { setWorkspaceStateAuthUser } from '../../src/lib/workspaceState';
import { ProjectWorkspaceSettings } from '../../src/views/ProjectWorkspaceSettings';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
setWorkspaceStateAuthUser('user-a');

const host: Host = {
  id: 'win',
  name: 'win',
  kind: 'local',
  enabled: true,
  status: 'online',
  platform: 'win32',
  caseSensitivity: 'insensitive',
  lastSeenAt: Date.now(),
  error: null,
  serverVersion: '0.1.73',
};

function verifiedWorkspace(id: string, cwd: string): Workspace {
  const mapping: PathMapping = {
    id: `mapping-${id}`,
    hostId: host.id,
    workspaceId: id,
    localRoot: cwd,
    hostRoot: cwd,
    state: 'verified',
    platform: 'win32',
    caseSensitivity: 'insensitive',
    homePath: null,
    verifiedAt: 1,
    errorCode: null,
    error: null,
  };
  return {
    id,
    projectId: null,
    hostId: host.id,
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: mapping,
    verificationContext: {
      state: 'verified',
      reasonCode: null,
      verifiedHostId: null,
      verifiedHostName: null,
      conflictingWorkspaceId: null,
    },
  };
}

const workspaces = [
  verifiedWorkspace('ws-source', 'C:\\Projects\\Source'),
  verifiedWorkspace('ws-alias', 'C:\\Projects\\Source\\'),
];

createRoot(document.getElementById('root')!).render(
  <main data-deletion-fixture>
    <ProjectWorkspaceSettings
      hosts={[host]}
      projects={[]}
      initialWorkspaces={workspaces}
      onProjectsChange={() => {}}
      onProjectsImported={() => {}}
    />
  </main>,
);
