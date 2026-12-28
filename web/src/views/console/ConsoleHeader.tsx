import type { ReactNode } from 'react';
import { Menu, Plus } from 'lucide-react';
import type { Host } from '../../lib/api';
import type { RailProps } from '../../components/Rail';
import { Rail } from '../../components/Rail';
import { WorkspaceHeader, type InspectorMode } from '../../components/WorkspaceHeader';
import {
  WorkspaceTabBar,
  type WorkspaceTabItem,
} from '../../components/WorkspaceTabBar';
import type { SessionContextMenuHandlers } from '../../lib/sessionContextMenu';
import { IconButton } from '../../components/ui';
import { HostStatusDot } from '../../components/HostStatusDot';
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
  tabItems: WorkspaceTabItem[];
  activeTabId: string | null;
  compactHeader: boolean;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseOtherTabs?: (keepId: string) => void;
  onNewSession: () => void;
  onOpenTerminal: () => void;
  historyMenu?: ReactNode;
  secondaryTabId?: string | null;
  onSplitTab?: (tabId: string) => void;
  /** Optional custom rail node for mobile drawer (used in Workspace Chat mode). */
  drawerRailSlot?: ReactNode;
  /** Optional custom top tab bar (used in Workspace Chat mode). */
  tabBarSlot?: ReactNode;
  btwPanelSlot?: ReactNode;
  sessionContextHandlers?: SessionContextMenuHandlers;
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
  tabItems,
  activeTabId,
  compactHeader,
  onSelectTab,
  onCloseTab,
  onCloseOtherTabs,
  onNewSession,
  onOpenTerminal,
  historyMenu,
  secondaryTabId,
  onSplitTab,
  drawerRailSlot,
  tabBarSlot,
  btwPanelSlot,
  sessionContextHandlers,
  children,
}: ConsoleHeaderProps) {
  const { t } = useT();
  const selectedHost =
    hosts.find((host) => host.id === railProps.selectedHostId) ?? null;
  const stripHost = selectedHost ?? hosts[0] ?? null;
  const tabBar =
    tabBarSlot ?? (
      <WorkspaceTabBar
        items={tabItems}
        activeId={activeTabId}
        compact={compactHeader}
        onSelect={onSelectTab}
        onClose={onCloseTab}
        onCloseOthers={onCloseOtherTabs}
        onNewSession={onNewSession}
        onOpenTerminal={onOpenTerminal}
        historyMenu={historyMenu}
        secondaryTabId={secondaryTabId}
        onSplitTab={onSplitTab}
        sessionContextHandlers={sessionContextHandlers}
      />
    );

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
          <HostStatusDot status={stripHost?.status ?? 'unknown'} hostName={stripHost?.name} />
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
          {drawerRailSlot ?? (
            <Rail
              {...railProps}
              drawer
              onCloseDrawer={onCloseDrawer}
            />
          )}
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
          onToggleSplit={onSplitTab && activeTabId ? () => onSplitTab(activeTabId) : undefined}
          splitActive={Boolean(secondaryTabId)}
          sessionActions={sessionActions}
          contextLabel={stripHost?.name ?? t('console.start.noHost')}
          tabs={compactHeader ? undefined : tabBar}
        />
        {compactHeader ? tabBar : null}
        {btwPanelSlot ? (
          <div className="workbench-body--with-btw">
            <div className="workbench-body__main">{children}</div>
            {btwPanelSlot}
          </div>
        ) : children}
      </main>
    </>
  );
}
