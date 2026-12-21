import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { useEffect, useMemo, useState } from 'react';
import {
  type Host,
  type PathMapping,
  type Workspace,
} from '../../src/lib/api';
import { initLocale, useT } from '../../src/i18n/store';
import { groupHostWorkspaces } from '../../src/lib/projectGroups';
import {
  mergeWorkspaceState,
  refreshWorkspaceState,
  subscribeWorkspaceState,
  verifyWorkspaceAndRefresh,
} from '../../src/lib/workspaceState';
import {
  describeWorkspaceVerification,
} from '../../src/lib/workspaceVerification';
import {
  WORKSPACE_WARNING_PREFS_EVENT,
  loadIgnoredWorkspaceWarnings,
  setWorkspaceWarningIgnored,
} from '../../src/lib/workspaceWarningPrefs';
import { PaseoHostTree } from '../../src/components/rail/PaseoHostTree';
import { WorkspaceDirectoryPreview } from '../../src/components/rail/WorkspaceDirectoryPreview';
import { WorkspacePathVerification } from '../../src/views/settings/projects/WorkspacePathVerification';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();

const hosts: Host[] = [
  {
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
  },
  {
    id: 'zgca',
    name: 'zgca',
    kind: 'ssh',
    enabled: true,
    status: 'online',
    platform: 'posix',
    caseSensitivity: 'sensitive',
    lastSeenAt: Date.now(),
    error: null,
    serverVersion: '0.1.73',
  },
];

export function testMapping(
  workspace: Workspace,
  state: PathMapping['state'],
): PathMapping {
  return {
    id: `mapping-${workspace.id}`,
    hostId: workspace.hostId,
    workspaceId: workspace.id,
    localRoot: null,
    hostRoot: state === 'verified' ? workspace.cwd : null,
    state,
    platform: workspace.hostId === 'win' ? 'win32' : 'posix',
    caseSensitivity: workspace.hostId === 'win' ? 'insensitive' : 'sensitive',
    homePath: null,
    verifiedAt: state === 'verified' ? 1 : null,
    errorCode: state === 'failed' ? 'path_unverified' : null,
    error: state === 'failed' ? 'workspace root has not been verified on this Host' : null,
  };
}

export function testWorkspace(
  id: string,
  hostId: string,
  cwd: string,
  state: PathMapping['state'] | null,
): Workspace {
  const base: Workspace = {
    id,
    projectId: null,
    hostId,
    cwd,
    branch: null,
    kind: 'checkout',
    parentWorkspaceId: null,
    verification: null,
    verificationContext:
      state === 'verified'
        ? {
            state: 'verified',
            reasonCode: null,
            verifiedHostId: null,
            verifiedHostName: null,
            conflictingWorkspaceId: null,
          }
        : state === 'failed'
          ? {
              state: 'missing_path',
              reasonCode: 'path_unverified',
              verifiedHostId: null,
              verifiedHostName: null,
              conflictingWorkspaceId: null,
            }
          : null,
  };
  return state ? { ...base, verification: testMapping(base, state) } : base;
}

type FixtureBridge = {
  refresh: () => Promise<void>;
  verify: () => Promise<void>;
};

declare global {
  interface Window {
    __workspaceFixture?: FixtureBridge;
  }
}

const initialWorkspaces: Workspace[] = [
  testWorkspace('ws-win', 'win', 'C:\\Projects\\Repo', null),
  testWorkspace('ws-zgca', 'zgca', '/srv/repo', 'verified'),
];

function StateConsumer({
  kind,
  initial,
}: {
  kind: 'new-session' | 'draft' | 'delegation';
  initial: Workspace[];
}) {
  const [workspaces, setWorkspaces] = useState(initial);
  const [generation, setGeneration] = useState(0);
  useEffect(
    () =>
      subscribeWorkspaceState((detail) => {
        setWorkspaces((current) => mergeWorkspaceState(current, detail));
        setGeneration((current) => Math.max(current, detail.generation));
      }),
    [],
  );
  const workspace = workspaces.find((entry) => entry.id === 'ws-win');
  const state =
    workspace?.verificationContext?.state ??
    workspace?.verification?.state ??
    'unverified';
  return (
    <output
      data-workspace-consumer={kind}
      data-workspace-verification-state={state}
      data-state-generation={generation}
    >
      {kind}: {state}
    </output>
  );
}

function Fixture() {
  const { t } = useT();
  const [workspaces, setWorkspaces] = useState(initialWorkspaces);
  const [ignoredWarnings, setIgnoredWarnings] = useState(() =>
    loadIgnoredWorkspaceWarnings(),
  );
  const [verifyingWorkspaceId, setVerifyingWorkspaceId] = useState<string | null>(null);

  useEffect(
    () =>
      subscribeWorkspaceState((detail) =>
        setWorkspaces((current) => mergeWorkspaceState(current, detail)),
      ),
    [],
  );
  useEffect(() => {
    const sync = () => setIgnoredWarnings(loadIgnoredWorkspaceWarnings());
    window.addEventListener(WORKSPACE_WARNING_PREFS_EVENT, sync);
    return () => window.removeEventListener(WORKSPACE_WARNING_PREFS_EVENT, sync);
  }, []);
  useEffect(() => {
    void refreshWorkspaceState('ws-win').catch(() => undefined);
  }, []);

  const workspace =
    workspaces.find((entry) => entry.id === 'ws-win') ?? initialWorkspaces[0]!;
  const host = hosts.find((entry) => entry.id === workspace.hostId);
  const view = describeWorkspaceVerification(host, workspace, {
    t,
    verifying: verifyingWorkspaceId === workspace.id,
  });
  const warningIgnored = ignoredWarnings.has(JSON.stringify([workspace.hostId, workspace.id]));
  const hostNodes = useMemo(
    () => groupHostWorkspaces(hosts, new Map(), new Map(), [], { workspaces }),
    [workspaces],
  );

  window.__workspaceFixture = {
    refresh: async () => {
      await refreshWorkspaceState(workspace.id);
    },
    verify: async () => {
      await verifyWorkspaceAndRefresh(workspace.id);
    },
  };

  return (
    <main>
      <section
        data-fixture="rail"
        data-workspace-verification-state={view.state}
      >
        <PaseoHostTree
          hostNodes={hostNodes}
          selectedWorkspaceKey={null}
          collapsedHosts={new Set()}
          expandedUnmanaged={new Set()}
          onToggleHost={() => {}}
          onToggleUnmanaged={() => {}}
          onSelectWorkspace={() => {}}
          onAddWorkspace={() => {}}
          onNewSessionForWorkspace={() => {}}
          ignoredWorkspaceWarnings={ignoredWarnings}
        />
      </section>
      <section
        data-fixture="preview"
        data-workspace-verification-state={view.state}
      >
        <WorkspaceDirectoryPreview
          workspaceId={workspace.id}
          hostId={workspace.hostId}
          hostName={host?.name}
          cwd={workspace.cwd}
          verificationState={view.state}
          verificationContext={workspace.verificationContext ?? null}
          warningIgnored={warningIgnored}
          onToggleWarning={(ignored) => {
            setWorkspaceWarningIgnored(workspace.hostId, workspace.id, ignored);
          }}
        />
      </section>
      <section
        data-fixture="settings"
        data-workspace-verification-state={view.state}
      >
        <WorkspacePathVerification
          workspace={workspace}
          host={host}
          verifyingWorkspaceId={verifyingWorkspaceId}
          onVerify={(target) => {
            setVerifyingWorkspaceId(target.id);
            void verifyWorkspaceAndRefresh(target.id).finally(() =>
              setVerifyingWorkspaceId(null),
            );
          }}
        />
      </section>
      <StateConsumer kind="new-session" initial={initialWorkspaces} />
      <StateConsumer kind="draft" initial={initialWorkspaces} />
      <StateConsumer kind="delegation" initial={initialWorkspaces} />
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
