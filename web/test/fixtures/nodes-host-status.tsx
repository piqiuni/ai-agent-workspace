import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { NodesRemoteView } from '../../src/views/nodes/NodesRemoteView';
import { initLocale } from '../../src/i18n/store';
import '../../src/i18n/dialogCatalogs';
import type { Host } from '../../src/lib/api';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();

const now = Date.now();
const hosts: Host[] = [
  {
    id: 'win',
    name: 'win',
    kind: 'local',
    enabled: true,
    status: 'online',
    lastSeenAt: now,
    error: null,
    serverVersion: '0.1.73',
  },
  {
    id: 'remote',
    name: 'remote',
    kind: 'ssh',
    sshTarget: 'ubuntu@build.example.invalid',
    enabled: true,
    status: 'online',
    hostReachable: true,
    lastSeenAt: now,
    error: null,
    serverVersion: '0.1.73',
  },
];

const target = window as typeof window & { __nodesEvents?: string[] };
target.__nodesEvents = [];
const events = target.__nodesEvents;

createRoot(document.getElementById('root')!).render(
  <main className="activity-canvas-body" style={{ padding: 14 }}>
    <NodesRemoteView
      user={{ id: 'u1', username: 'admin', role: 'admin' }}
      hosts={hosts}
      services={[]}
      onAddHost={() => events.push('add-host')}
      onImportSshConfig={() => events.push('import-ssh')}
      onEditHost={(host) => events.push(`edit:${host.id}`)}
      onSetHostEnabled={async (host, enabled) => ({ ...host, enabled })}
      onOpenHostTerminal={(host) => events.push(`terminal:${host.id}`)}
      onOpenServiceTab={() => events.push('open-service-tab')}
      onOpenServices={() => events.push('open-services')}
      onOpenSettings={() => events.push('open-settings')}
    />
  </main>,
);
