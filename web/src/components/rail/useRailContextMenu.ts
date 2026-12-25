import { useEffect, type RefObject } from 'react';
import type { Host, SessionSummary } from '../../lib/api';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  type ContextMenuCustomEventDetail,
} from '../../lib/contextMenu';
import { desktopBridge } from '../../lib/desktop';
import type { PaseoHostNode, PaseoWorkspaceNode } from '../../lib/projectGroups';
import {
  buildSessionContextMenuItems,
  type SessionContextMenuHandlers,
} from '../../lib/sessionContextMenu';
import { buildProjectWorkspaceContextMenuItems } from '../../lib/workspaceContextMenu';
import { verifyWorkspaceAndRefresh } from '../../lib/workspaceState';
import type { Translator } from '../../i18n/store';

export interface RailContextMenuOptions {
  asideRef: RefObject<HTMLElement | null>;
  hosts: readonly Host[];
  hostNodes: readonly PaseoHostNode[];
  sessionsByHost: ReadonlyMap<string, SessionSummary[]>;
  selectedHostId: string | null;
  selectedSessionId: string | null;
  unread: ReadonlySet<string>;
  resolvedContextHandlers: SessionContextMenuHandlers;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  onOpenWorkspaceTerminal?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onVerifyWorkspace?: (workspaceId: string) => void;
  onOpenSettings?: () => void;
  t: Translator['t'];
}

export function findRailSessionForElement(
  element: Element | null,
  sessionsByHost: ReadonlyMap<string, SessionSummary[]>,
): { hostId: string; session: SessionSummary } | null {
  const row = element?.closest('[data-context-type="session"]') ?? null;
  if (!row) return null;
  const hostId = row.getAttribute('data-host-id') ?? '';
  const sessionId = row.getAttribute('data-session-id') ?? '';
  if (!hostId || !sessionId) return null;
  const found =
    sessionsByHost.get(hostId)?.find((entry) => entry.id === sessionId) ?? null;
  if (!found) return null;
  return { hostId, session: found };
}

export function useRailContextMenu({
  asideRef,
  hosts,
  hostNodes,
  sessionsByHost,
  selectedHostId,
  selectedSessionId,
  unread,
  resolvedContextHandlers,
  onNewSessionForWorkspace,
  onCreateTaskWorkspace,
  onOpenProjectFolder,
  onOpenWorkspaceTerminal,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onVerifyWorkspace,
  onOpenSettings,
  t,
}: RailContextMenuOptions): void {
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    const onContextMenu = (event: Event) => {
      const detail = (event as CustomEvent<ContextMenuCustomEventDetail>).detail;
      if (!detail) return;
      const targetEl =
        detail.target instanceof Element
          ? detail.target
          : detail.target instanceof Node
            ? detail.target.parentElement
            : null;

      if (detail.contextType === 'project') {
        const projectEl = targetEl?.closest('[data-context-type="project"]') ?? null;
        const wsKey = projectEl?.getAttribute('data-workspace-key') ?? '';
        const wsNode = hostNodes
          .flatMap((hostNode) => [...hostNode.workspaces, ...hostNode.unmanaged])
          .find((entry) => entry.workspaceKey === wsKey);
        if (!wsNode) return;
        const host = hosts.find((entry) => entry.id === wsNode.hostId);
        detail.setItems(
          buildProjectWorkspaceContextMenuItems(
            host,
            wsNode,
            {
              onNewChat: () => onNewSessionForWorkspace(wsNode),
              onNewTaskWorkspace:
                wsNode.cwd && onCreateTaskWorkspace
                  ? () =>
                      onCreateTaskWorkspace({
                        hostId: wsNode.hostId,
                        projectCwd: wsNode.cwd!,
                        projectName: wsNode.name,
                      })
                  : undefined,
              onNewTerminal: onOpenWorkspaceTerminal
                ? () => onOpenWorkspaceTerminal(wsNode)
                : undefined,
              onOpenFolder:
                wsNode.cwd && onOpenProjectFolder
                  ? () => onOpenProjectFolder(wsNode.hostId, wsNode.cwd!)
                  : undefined,
              onCopyPath: wsNode.cwd
                ? () => {
                    void desktopBridge.copyText(wsNode.cwd!).catch(() => {});
                  }
                : undefined,
              onVerifyPath: wsNode.workspaceId
                ? () => {
                    if (onVerifyWorkspace) onVerifyWorkspace(wsNode.workspaceId!);
                    else void verifyWorkspaceAndRefresh(wsNode.workspaceId!).catch(() => {});
                  }
                : undefined,
              onTogglePin:
                wsNode.workspaceId && onToggleWorkspacePin
                  ? () => onToggleWorkspacePin(wsNode, !wsNode.pinned)
                  : undefined,
              onManageInSettings: onOpenSettings,
              onCreateWorktree:
                wsNode.cwd && onCreateTaskWorkspace
                  ? () =>
                      onCreateTaskWorkspace({
                        hostId: wsNode.hostId,
                        projectCwd: wsNode.cwd!,
                        projectName: wsNode.name,
                        defaultWorktree: true,
                      })
                  : undefined,
              onRequestArchive:
                wsNode.workspaceId && onRequestArchiveWorkspace
                  ? () => onRequestArchiveWorkspace(wsNode)
                  : undefined,
            },
            t,
          ),
        );
        return;
      }

      if (detail.contextType !== 'session') return;
      const match = findRailSessionForElement(targetEl, sessionsByHost);
      if (!match) return;
      const key = `${match.hostId}:${match.session.id}`;
      const isSelected =
        match.hostId === selectedHostId && match.session.id === selectedSessionId;
      const isUnread =
        match.session.markedUnread === true || (unread.has(key) && !isSelected);
      detail.setItems(
        buildSessionContextMenuItems({
          hostId: match.hostId,
          session: match.session,
          isUnread,
          handlers: resolvedContextHandlers,
          t,
          includeOpen: true,
          includeSplit: Boolean(resolvedContextHandlers.onOpenSessionInSplit),
        }),
      );
    };
    aside.addEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
    return () => aside.removeEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
  }, [
    asideRef,
    hostNodes,
    hosts,
    onCreateTaskWorkspace,
    onNewSessionForWorkspace,
    onOpenProjectFolder,
    onOpenSettings,
    onOpenWorkspaceTerminal,
    onRequestArchiveWorkspace,
    onToggleWorkspacePin,
    onVerifyWorkspace,
    resolvedContextHandlers,
    selectedHostId,
    selectedSessionId,
    sessionsByHost,
    t,
    unread,
  ]);
}
