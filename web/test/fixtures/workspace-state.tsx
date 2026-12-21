import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { useEffect, useMemo, useState } from 'react';
import {
  type Host,
  type PathMapping,
  type SessionSummary,
  type Workspace,
} from '../../src/lib/api';
import type { DraftSessionState } from '../../src/lib/draftSession';
import { initLocale, useT } from '../../src/i18n/store';
import { groupHostWorkspaces } from '../../src/lib/projectGroups';
import {
  mergeWorkspaceState,
  refreshWorkspaceState,
  setWorkspaceStateAuthUser,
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
import { DraftSessionView } from '../../src/components/DraftSessionView';
import { ForkSessionDialog } from '../../src/views/ForkDialogs';
import { DelegationComposeDialog } from '../../src/views/DelegationComposeDialog';
import { DelegationPresetEditor } from '../../src/views/orchestrate/DelegationPresetEditor';
import { NewSessionDialog } from '../../src/views/NewSessionDialog';
import { useDelegationReviewData } from '../../src/views/delegation/useDelegationReviewData';
import { WorkspacePathVerification } from '../../src/views/settings/projects/WorkspacePathVerification';
import '../../src/styles/theme.css';
import '../../src/styles/components.css';

initLocale();
setWorkspaceStateAuthUser('user-a');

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
  setAuthUser: (userId: string | null) => void;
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

const draftState: DraftSessionState = {
  id: 'draft-fixture',
  hostId: 'win',
  workspaceId: 'ws-win',
  cwd: 'C:\\Projects\\Repo',
  workspaceKey: 'win::c:/projects/repo',
  provider: 'codex',
  model: '',
  effort: '',
  permission: 'default',
  initialText: '',
  lockWorkspace: true,
  sourceLabel: null,
};

const forkSource = {
  id: 'session-fixture',
  nativeId: 'native-fixture',
  conversationId: 'conversation-fixture',
  provider: 'codex',
  hostId: 'win',
  title: 'Fixture session',
  status: 'idle',
  cwd: 'C:\\Projects\\Repo',
} as SessionSummary;

const actualConsumerCss = `
  [data-fixture="actual-consumers"] .dialog-layer {
    position: static !important;
    inset: auto !important;
    background: transparent !important;
    padding: 0 !important;
  }
  [data-fixture="actual-consumers"] .dialog {
    position: static !important;
    width: auto !important;
    max-width: none !important;
    max-height: none !important;
    margin: 0 0 16px !important;
  }
`;

function DelegationReviewProbe() {
  const { t } = useT();
  const data = useDelegationReviewData({
    hosts,
    initialDelegationId: null,
    t,
  });
  const workspace = data.workspaces.find((entry) => entry.hostId === hosts[0]!.id);
  const state = workspace
    ? describeWorkspaceVerification(hosts[0], workspace, {
        t,
        allWorkspaces: data.workspaces,
        hosts,
      }).state
    : 'unverified';
  return (
    <output
      data-fixture-consumer="delegation-review"
      data-workspace-verification-state={state}
    >
      delegation-review: {state}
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
  const [generation, setGeneration] = useState(0);

  useEffect(
    () =>
      subscribeWorkspaceState((detail) => {
        setWorkspaces((current) => mergeWorkspaceState(current, detail));
        setGeneration((current) => Math.max(current, detail.generation));
      }),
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
    setAuthUser: (userId) => {
      setWorkspaceStateAuthUser(userId);
    },
  };

  return (
    <main
      data-fixture-root
      data-state-generation={generation}
    >
      <style>{actualConsumerCss}</style>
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
      <section
        data-fixture="actual-consumers"
        data-workspace-verification-state={view.state}
      >
        <div data-fixture="new-session">
          <NewSessionDialog
            hosts={hosts}
            projects={[]}
            initialHostId="win"
            initialProvider="codex"
            initialCwd="C:\\Projects\\Repo"
            onClose={() => {}}
            onCreated={() => {}}
          />
        </div>
        <div data-fixture="draft">
          <DraftSessionView
            userId="user-a"
            draft={draftState}
            hosts={hosts}
            workspaces={workspaces}
            onChangeDraft={() => {}}
            onSessionCreated={() => {}}
          />
        </div>
        <div data-fixture="delegation">
          <DelegationComposeDialog
            hosts={hosts}
            workspaces={workspaces}
            sessionHostId="win"
            sessionProviderId="codex"
            userId="user-a"
            onClose={() => {}}
            onCreated={() => {}}
          />
        </div>
        <div data-fixture="preset">
          <DelegationPresetEditor
            userId="user-a"
            hosts={hosts}
            mode="edit"
            preset={null}
            onClose={() => {}}
            onSaved={() => {}}
            onCreated={() => {}}
          />
        </div>
        <div data-fixture="fork">
          <ForkSessionDialog
            source={forkSource}
            sourceHostId="win"
            hosts={hosts}
            onClose={() => {}}
            onCreated={() => {}}
            onOpenSource={() => {}}
          />
        </div>
        <div data-fixture="delegation-review">
          <DelegationReviewProbe />
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
