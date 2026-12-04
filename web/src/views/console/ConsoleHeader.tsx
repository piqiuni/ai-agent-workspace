import type { ReactNode } from 'react';
import { Menu, Plus } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { RailProps } from '../../components/Rail';
import { Rail } from '../../components/Rail';
import { WorkspaceHeader, type InspectorMode } from '../../components/WorkspaceHeader';
import { WindowControls } from '../../components/WindowControls';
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
  projectTitle: string;
  panelMode: InspectorMode;
  artifactOpen: boolean;
  showInspector: (mode: InspectorMode) => void;
  inspectorAvailable: Partial<Record<InspectorMode, boolean>>;
  sessionActions: ReactNode;
  windowControls?: ReactNode;
  tabItems: WorkspaceTabItem[];
  activeTabId: string | null;
  compactHeader: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  historyMenu?: ReactNode;
  secondaryTabId?: string | null;
  onSplitTab?: (tabId: string) => void;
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
  projectTitle,
  panelMode,
  artifactOpen,
  showInspector,
  inspectorAvailable,
  sessionActions,
  windowControls,
  tabItems,
  activeTabId,
  compactHeader,
  onSelectTab,
  onCloseTab,
  onNewSession,
  onOpenTerminal,
  historyMenu,
  secondaryTabId,
  onSplitTab,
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
          inspector={panelMode}
          inspectorOpen={artifactOpen}
          onInspector={showInspector}
          inspectorAvailable={inspectorAvailable}
          sessionActions={sessionActions}
          windowControls={windowControls ?? <WindowControls />}
        />
        <WorkspaceTabBar
          items={tabItems}
          activeId={activeTabId}
          compact={compactHeader}
          onSelect={onSelectTab}
          onClose={onCloseTab}
          onNewSession={onNewSession}
          onOpenTerminal={onOpenTerminal}
          historyMenu={historyMenu}
          secondaryTabId={secondaryTabId}
          onSplitTab={onSplitTab}
        />
        {children}
      </main>
    </>
  );
}
