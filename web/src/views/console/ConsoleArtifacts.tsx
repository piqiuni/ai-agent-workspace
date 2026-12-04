import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  type ApprovalDecision,
  type ApprovalEvent,
  type Host,
  type MediaRef,
  type ServiceInfo,
  type SessionSummary,
} from '../../lib/api';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import type { WorkspaceTab } from '../../lib/workspaceTabs';
import { LazyPanel } from '../../components/LazyPanel';
import { useT } from '../../i18n/store';

export interface ConsoleArtifactsProps {
  artifactOpen: boolean;
  panelMode: InspectorMode;
  resizing: 'rail' | 'artifact' | null;
  startResize: (
    side: 'rail' | 'artifact',
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  services: ServiceInfo[];
  hosts: Host[];
  activeTab: WorkspaceTab | null;
  openServiceTab: (service: ServiceInfo) => void;
  setArtifactOpen: (open: boolean) => void;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  session: SessionSummary | null;
  selectedHost: Host | null;
  selectedClaude: boolean;
  preview: MediaRef | null;
  setPreview: (preview: MediaRef | null) => void;
  openMedia: (media: MediaRef) => void;
  structure: TurnView[];
  store: TranscriptStore;
  approvals: ApprovalEvent[];
  approvalBusyId: string | null;
  decideApproval: (
    approval: ApprovalEvent,
    decision: ApprovalDecision,
  ) => Promise<void>;
  selectSession: (hostId: string, sessionId: string) => void;
  terminalHandoff:
    | (TerminalDraftHandoff & { hostId: string; sessionId: string })
    | null;
  onHandoffPasted: () => void;
}

export function ConsoleArtifacts(props: ConsoleArtifactsProps) {
  const { t } = useT();
  const {
    artifactOpen,
    panelMode,
    resizing,
    startResize,
    services,
    hosts,
    activeTab,
    openServiceTab,
    setArtifactOpen,
    selectedHostId,
    selectedSessionId,
    session,
    selectedHost,
    selectedClaude,
    preview,
    setPreview,
    openMedia,
    structure,
    store,
    approvals,
    approvalBusyId,
    decideApproval,
    selectSession,
    terminalHandoff,
    onHandoffPasted,
  } = props;

  if (
    !artifactOpen ||
    !(
      panelMode === 'preview' ||
      panelMode === 'worker' ||
      (session && (!selectedClaude || panelMode === 'terminal'))
    )
  ) {
    return null;
  }

  return (
    <>
      <div
        className={`pane-splitter pane-splitter--artifact${
          resizing === 'artifact' ? ' pane-splitter--active' : ''
        }`}
        role="separator"
        aria-label={t('console.action.resizeArtifact')}
        onPointerDown={(event) => startResize('artifact', event)}
      />
      {panelMode === 'worker' ? (
        <LazyPanel
          label={t('worker.title')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/CodexWorkerPanel').then((module) => ({
              default: module.CodexWorkerPanel,
            }))
          }
          render={(CodexWorkerPanel) => (
            <CodexWorkerPanel
              onClose={() => setArtifactOpen(false)}
              activeHostId={selectedHostId}
              activeSessionId={selectedSessionId}
              activeIdentityKey={session?.identityKey ?? null}
              onOpenSession={selectSession}
            />
          )}
        />
      ) : panelMode === 'preview' ? (
        <LazyPanel
          label={t('console.title.servicePreview')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/ServicePanel').then((module) => ({
              default: module.ServicePanel,
            }))
          }
          render={(ServicePanel) => (
            <ServicePanel
              services={services}
              hosts={hosts}
              activeServiceId={
                activeTab?.kind === 'service' ? activeTab.serviceId : null
              }
              onOpenService={openServiceTab}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : panelMode === 'terminal' ? (
        <LazyPanel
          label={t('console.terminal.title')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/TerminalPanel').then((module) => ({
              default: module.TerminalPanel,
            }))
          }
          render={(TerminalPanel) => (
            <TerminalPanel
              hostId={selectedHostId}
              sessionId={selectedSessionId}
              cwd={session?.cwd ?? null}
              hostKind={selectedHost?.kind ?? null}
              provider={selectedClaude ? 'claude-code' : 'codex'}
              handoff={
                terminalHandoff?.hostId === selectedHostId &&
                terminalHandoff.sessionId === selectedSessionId
                  ? terminalHandoff
                  : null
              }
              onHandoffPasted={onHandoffPasted}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : session ? (
        <LazyPanel
          label={t('console.action.openArtifact')}
          onClose={() => setArtifactOpen(false)}
          load={() =>
            import('../../components/ArtifactPanel').then((module) => ({
              default: module.ArtifactPanel,
            }))
          }
          render={(ArtifactPanel) => (
            <ArtifactPanel
              session={session}
              hostId={selectedHostId}
              preview={preview}
              onClearPreview={() => setPreview(null)}
              onOpenMedia={openMedia}
              structure={structure}
              store={store}
              approvals={approvals}
              approvalBusyId={approvalBusyId}
              onApprovalDecision={(approval: ApprovalEvent, decision: ApprovalDecision) =>
                void decideApproval(approval, decision)
              }
              onOpenSession={selectSession}
              onClose={() => setArtifactOpen(false)}
            />
          )}
        />
      ) : null}
    </>
  );
}
