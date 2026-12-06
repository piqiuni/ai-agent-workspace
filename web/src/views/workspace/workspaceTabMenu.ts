import { desktopBridge } from '../../lib/desktop';
import type { ContextMenuItem } from '../../lib/contextMenu';
import {
  buildSessionContextMenuItems,
  type SessionContextMenuHandlers,
} from '../../lib/sessionContextMenu';
import type { WorkspaceTabItem } from '../../components/WorkspaceTabBar';
import type { HistorySessionItem } from '../../components/WorkspaceHistoryMenu';
import type { Translator } from '../../i18n/store';

export function buildWorkspaceTabBarContextMenu(options: {
  contextType: string;
  contextId: string;
  targetHostId?: string | null;
  items: readonly WorkspaceTabItem[];
  workspaceSessions: readonly HistorySessionItem[];
  archivedSessions: readonly HistorySessionItem[];
  unread: ReadonlySet<string>;
  activeSessionKey: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onCloseOthers?: (keepId: string) => void;
  onSplitTab?: (tabId: string) => void;
  onSelectWorkspaceSession: (hostId: string, sessionId: string) => void;
  onClosePicker: () => void;
  sessionContextHandlers?: SessionContextMenuHandlers;
  t: Translator['t'];
}): ContextMenuItem[] | null {
  const {
    contextType,
    contextId,
    targetHostId = null,
    items,
    workspaceSessions,
    archivedSessions,
    unread,
    activeSessionKey,
    onSelect,
    onClose,
    onCloseOthers,
    onSplitTab,
    onSelectWorkspaceSession,
    onClosePicker,
    sessionContextHandlers,
    t,
  } = options;

  if (contextType === 'session' && sessionContextHandlers) {
    const match =
      [...workspaceSessions, ...archivedSessions].find(
        (entry) =>
          entry.session.id === contextId &&
          (!targetHostId || entry.hostId === targetHostId),
      ) ?? null;
    if (!match) return null;
    const key = `${match.hostId}:${match.session.id}`;
    const isUnread =
      match.session.markedUnread === true ||
      (unread.has(key) && key !== activeSessionKey);
    return buildSessionContextMenuItems({
      hostId: match.hostId,
      session: match.session,
      isUnread,
      handlers: {
        ...sessionContextHandlers,
        onOpenSession: (hostId, sess) => {
          onSelectWorkspaceSession(hostId, sess.id);
          onClosePicker();
        },
      },
      t,
    });
  }

  if (contextType !== 'workspace-tab') return null;
  const tab = items.find((entry) => entry.id === contextId);
  if (!tab) return null;

  const canSplit =
    Boolean(onSplitTab) &&
    (tab.kind === 'agent' || tab.kind === 'terminal') &&
    !tab.dormant;
  const otherIds = items.filter((entry) => entry.id !== tab.id).map((entry) => entry.id);
  const tabCloseItems: ContextMenuItem[] = [
    {
      id: 'tab-close',
      label: t('common.contextMenu.closeTab'),
      icon: 'x',
      onSelect: () => onClose(tab.id),
    },
    {
      id: 'tab-close-others',
      label: t('common.contextMenu.closeOtherTabs'),
      icon: 'x',
      disabled: otherIds.length === 0,
      onSelect: () => {
        if (onCloseOthers) onCloseOthers(tab.id);
        else for (const otherId of otherIds) onClose(otherId);
      },
    },
  ];

  if (tab.kind === 'agent' && tab.hostId && tab.session && sessionContextHandlers) {
    const sessionItems = buildSessionContextMenuItems({
      hostId: tab.hostId,
      session: tab.session,
      isUnread: Boolean(tab.isUnread || tab.session.markedUnread),
      handlers: {
        ...sessionContextHandlers,
        onOpenSession: () => onSelect(tab.id),
        onOpenSessionInSplit:
          canSplit && onSplitTab
            ? () => onSplitTab(tab.id)
            : sessionContextHandlers.onOpenSessionInSplit,
      },
      t,
      includeOpen: false,
      includeSplit: canSplit && Boolean(onSplitTab),
    });
    return [
      ...sessionItems,
      { kind: 'separator', id: 'tab-session-sep' },
      ...tabCloseItems,
    ];
  }

  const menuItems: ContextMenuItem[] = [...tabCloseItems];
  if (canSplit && onSplitTab) {
    menuItems.push({
      id: 'tab-split',
      label: t('common.contextMenu.splitTab'),
      icon: 'columns',
      onSelect: () => onSplitTab(tab.id),
    });
  }
  menuItems.push(
    { kind: 'separator', id: 'tab-sep' },
    {
      id: 'tab-copy-title',
      label: t('common.contextMenu.copyTabTitle'),
      icon: 'copy',
      onSelect: () => desktopBridge.copyText(tab.title),
    },
  );
  return menuItems;
}
