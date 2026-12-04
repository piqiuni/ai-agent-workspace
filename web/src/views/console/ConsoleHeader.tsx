import type { ReactNode } from 'react';
import { Inbox, Menu, Plus, Settings } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { AttentionSnapshot } from '../../lib/desktop';
import { attentionBadgeLabel } from '../../lib/attention';
import type { RailProps } from '../../components/Rail';
import { Rail } from '../../components/Rail';
import { WorkspaceHeader, type InspectorMode } from '../../components/WorkspaceHeader';
import {
  WorkspaceTabBar,
  type WorkspaceTabItem,
} from '../../components/WorkspaceTabBar';
import { IconButton, StatusDot } from '../../components/ui';
import { useT } from '../../i18n/store';

export interface ConsoleHeaderProps {
  railProps: RailProps;
  hosts: Host[];
  drawerOpen: boolean;
  onOpenDrawer: () => void;
  onCloseDrawer: () => void;
  onAddHost: () => void;
  railCollapsed: boolean;
  onToggleRail: () => void;
  attention: AttentionSnapshot | null;
  attentionCount: number;
  projectTitle: string;
  panelMode: InspectorMode;
  artifactOpen: boolean;
  showInspector: (mode: InspectorMode) => void;
  inspectorAvailable: Partial<Record<InspectorMode, boolean>>;
  onOpenInbox: () => void;
  onOpenTasks: () => void;
  onOpenWorker: () => void;
  onOpenSettings: () => void;
  showSettings: boolean;
  sessionActions: ReactNode;
  tabItems: WorkspaceTabItem[];
  activeTabId: string | null;
  compactHeader: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  children: ReactNode;
}

export function ConsoleHeader({
  railProps,
  hosts,
  drawerOpen,
  onOpenDrawer,
  onCloseDrawer,
  onAddHost,
  railCollapsed,
  onToggleRail,
  attention,
  attentionCount,
  projectTitle,
  panelMode,
  artifactOpen,
  showInspector,
  inspectorAvailable,
  onOpenInbox,
  onOpenTasks,
  onOpenWorker,
  onOpenSettings,
  showSettings,
  sessionActions,
  tabItems,
  activeTabId,
  compactHeader,
  onSelectTab,
  onCloseTab,
  onNewSession,
  onOpenTerminal,
  children,
}: ConsoleHeaderProps) {
  const { t } = useT();
  const selectedHost =
    hosts.find((host) => host.id === railProps.selectedHostId) ?? null;
  const stripHost = selectedHost ?? hosts[0] ?? null;

  return (
    <>
      <div className="rail-strip" aria-label={t('console.action.sessionRail')}>
        <IconButton
          icon={Menu}
          label={t('console.action.openSessionList')}
          onClick={onOpenDrawer}
        />
        <span
          className="strip-host"
          title={stripHost?.name ?? t('console.start.noHost')}
        >
          <StatusDot status={stripHost?.status ?? 'unknown'} />
          <span className="strip-host-name">
            {stripHost?.name ?? t('console.start.noHost')}
          </span>
        </span>
        <IconButton
          icon={Plus}
          label={t('common.action.addHostShort')}
          onClick={onAddHost}
        />
        <IconButton
          icon={Inbox}
          label={attentionBadgeLabel(attention, t)}
          badge={attentionCount}
          onClick={onOpenInbox}
        />
        <IconButton
          icon={Settings}
          label={t('common.label.settings')}
          onClick={onOpenSettings}
        />
      </div>

      {drawerOpen ? (
        <div className="drawer-layer" role="presentation">
          <Rail
            {...railProps}
            drawer
            onCloseDrawer={onCloseDrawer}
          />
        </div>
      ) : null}

      <main className="workbench">
        <WorkspaceHeader
          title={projectTitle}
          railCollapsed={railCollapsed}
          onToggleRail={onToggleRail}
          approvalCount={attentionCount}
          onOpenInbox={onOpenInbox}
          onOpenTasks={onOpenTasks}
          inspector={panelMode}
          inspectorOpen={artifactOpen}
          onInspector={showInspector}
          inspectorAvailable={inspectorAvailable}
          onOpenWorker={onOpenWorker}
          onOpenSettings={onOpenSettings}
          showSettings={showSettings}
          sessionActions={sessionActions}
        />
        <WorkspaceTabBar
          items={tabItems}
          activeId={activeTabId}
          compact={compactHeader}
          onSelect={onSelectTab}
          onClose={onCloseTab}
          onNewSession={onNewSession}
          onOpenTerminal={onOpenTerminal}
        />
        {children}
      </main>
    </>
  );
}
