import type {
  ArchivePreflightResult,
  Host,
  LogicalProject,
  SessionSummary,
  TaskWorkspace,
  Workspace,
} from '../../lib/api';
import type { RecentWorkspaceEntry } from '../../lib/recentWorkspaces';
import { CommandPalette, type CommandPaletteTab } from '../../components/CommandPalette';
import { ArchivePreflightDialog } from '../../components/ArchivePreflightDialog';
import { RecentWorkspaceSwitcher } from '../../components/RecentWorkspaceSwitcher';
import type { ActivityId, ActivityRegistration } from '../shell/activityRegistry';
import type { ArchivePreflightTarget } from './usePaseoUxSuite';

export interface PaseoUxOverlaysProps {
  commandPaletteOpen: boolean;
  commandPaletteTab: CommandPaletteTab;
  onCloseCommandPalette: () => void;
  activities: readonly ActivityRegistration[];
  activeActivity: ActivityId;
  hosts: readonly Host[];
  sessionsByHost: ReadonlyMap<string, readonly SessionSummary[]>;
  archivedSessionsByHost?: ReadonlyMap<string, readonly SessionSummary[]>;
  logicalProjects?: readonly LogicalProject[];
  workspaces: readonly Workspace[];
  taskWorkspaces: readonly TaskWorkspace[];
  onSelectActivity: (id: ActivityId) => void;
  onSelectSession: (hostId: string, sessionId: string) => void;
  onRestoreSession: (hostId: string, session: SessionSummary) => void;
  onRestoreWorkspace: (workspace: Workspace) => void;
  onRestoreTaskWorkspace: (workspace: TaskWorkspace) => void;
  onNewSession: () => void;
  onToggleRail: () => void;
  onOpenTerminal: () => void;
  onToggleSplit?: () => void;
  onOpenSettings: () => void;
  switcherOpen: boolean;
  switcherItems: readonly RecentWorkspaceEntry[];
  switcherIndex: number;
  onSwitcherHighlight: (index: number) => void;
  onSwitcherSelect: (entry: RecentWorkspaceEntry) => void;
  onSwitcherClose: () => void;
  preflightTarget: ArchivePreflightTarget | null;
  preflightResult: ArchivePreflightResult | null;
  preflightLoading: boolean;
  preflightBusy: boolean;
  preflightError: string;
  onCancelArchive: () => void;
  onConfirmArchive: () => void;
}

export function PaseoUxOverlays(props: PaseoUxOverlaysProps) {
  return (
    <>
      <CommandPalette
        open={props.commandPaletteOpen}
        onClose={props.onCloseCommandPalette}
        initialTab={props.commandPaletteTab}
        activities={props.activities}
        activeActivity={props.activeActivity}
        hosts={props.hosts}
        sessionsByHost={props.sessionsByHost}
        archivedSessionsByHost={props.archivedSessionsByHost}
        logicalProjects={props.logicalProjects}
        workspaces={props.workspaces}
        taskWorkspaces={props.taskWorkspaces}
        onSelectActivity={props.onSelectActivity}
        onSelectSession={props.onSelectSession}
        onRestoreSession={props.onRestoreSession}
        onRestoreWorkspace={props.onRestoreWorkspace}
        onRestoreTaskWorkspace={props.onRestoreTaskWorkspace}
        onNewSession={props.onNewSession}
        onToggleRail={props.onToggleRail}
        onOpenTerminal={props.onOpenTerminal}
        onToggleSplit={props.onToggleSplit}
        onOpenSettings={props.onOpenSettings}
      />
      <RecentWorkspaceSwitcher
        open={props.switcherOpen}
        items={props.switcherItems}
        activeIndex={props.switcherIndex}
        onHighlight={props.onSwitcherHighlight}
        onSelect={props.onSwitcherSelect}
        onClose={props.onSwitcherClose}
      />
      <ArchivePreflightDialog
        open={Boolean(props.preflightTarget)}
        targetName={props.preflightTarget?.name ?? ''}
        preflight={props.preflightResult}
        loading={props.preflightLoading}
        busy={props.preflightBusy}
        error={props.preflightError}
        onCancel={props.onCancelArchive}
        onConfirm={props.onConfirmArchive}
      />
    </>
  );
}
