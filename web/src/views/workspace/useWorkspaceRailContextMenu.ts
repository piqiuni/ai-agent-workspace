import { useEffect, type RefObject } from 'react';
import type { Host, SessionSummary, TaskWorkspace } from '../../lib/api';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  type ContextMenuCustomEventDetail,
  type ContextMenuItem,
} from '../../lib/contextMenu';
import { desktopBridge } from '../../lib/desktop';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import {
  buildSessionContextMenuItems,
  type SessionContextMenuHandlers,
} from '../../lib/sessionContextMenu';
import { findRailSessionForElement } from '../../components/rail/useRailContextMenu';
import {
  buildProjectWorkspaceContextMenuItems,
  buildWorkspaceContextMenuItems,
} from '../../lib/workspaceContextMenu';
import { verifyWorkspaceAndRefresh } from '../../lib/workspaceState';
import type { Translator } from '../../i18n/store';
import '../../i18n/uxOverhaulCatalogs';
import type { DraggedSessionPayload } from './MoveSessionWorktreeDialog';

export interface BuildWorkspaceSessionMenuInput {
  hostId: string;
  session: SessionSummary;
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
  unread?: ReadonlySet<string>;
  sessionContextHandlers?: SessionContextMenuHandlers;
  onOpenSession?: (hostId: string, session: SessionSummary) => void;
  t: Translator['t'];
}

/**
 * Shared builder for right-clicking a 3rd-level session row (under a subtask
 * or in a workspace's standalone chat list) inside WorkspaceOnlyRail.
 */
export function buildWorkspaceSessionContextMenuItems({
  hostId,
  session,
  selectedHostId = null,
  selectedSessionId = null,
  unread,
  sessionContextHandlers,
  onOpenSession,
  t,
}: BuildWorkspaceSessionMenuInput): ContextMenuItem[] {
  const key = `${hostId}:${session.id}`;
  const isSelected = hostId === selectedHostId && session.id === selectedSessionId;
  const isUnread =
    session.markedUnread === true || (Boolean(unread?.has(key)) && !isSelected);
  const handlers: SessionContextMenuHandlers = {
    ...sessionContextHandlers,
    onOpenSession:
      onOpenSession ?? sessionContextHandlers?.onOpenSession,
  };
  return buildSessionContextMenuItems({
    hostId,
    session,
    isUnread,
    handlers,
    t,
    includeOpen: true,
    includeSplit: Boolean(handlers.onOpenSessionInSplit),
  });
}

export interface WorkspaceRailContextMenuOptions {
  asideRef: RefObject<HTMLElement | null>;
  hostById: ReadonlyMap<string, Host>;
  projectNodeByKey: ReadonlyMap<string, PaseoWorkspaceNode>;
  taskWorkspaceById: ReadonlyMap<string, TaskWorkspace>;
  sessionsByHost: ReadonlyMap<string, SessionSummary[]>;
  selectedHostId?: string | null;
  selectedSessionId?: string | null;
  unread?: ReadonlySet<string>;
  sessionContextHandlers?: SessionContextMenuHandlers;
  onSelectSession?: (node: PaseoWorkspaceNode, session: SessionSummary) => void;
  onSelectTaskSession?: (workspace: TaskWorkspace, session: SessionSummary) => void;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onImportStandaloneToTask?: (workspace: TaskWorkspace) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onRenameTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onManageTaskWorkspaceTags?: (workspace: TaskWorkspace) => void;
  onManageTaskWorkspaceWorktree?: (workspace: TaskWorkspace) => void;
  onToggleArchiveTaskWorkspace?: (workspace: TaskWorkspace, archived: boolean) => void;
  onOpenTaskWorkspaceFolder?: (workspace: TaskWorkspace) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  onOpenWorkspaceTerminal?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onVerifyWorkspace?: (workspaceId: string) => void;
  onRequestMoveSession?: (payload: DraggedSessionPayload) => void;
  onOpenSettings?: () => void;
  t: Translator['t'];
}

export function useWorkspaceRailContextMenu({
  asideRef,
  hostById,
  projectNodeByKey,
  taskWorkspaceById,
  sessionsByHost,
  selectedHostId,
  selectedSessionId,
  unread,
  sessionContextHandlers,
  onSelectSession,
  onSelectTaskSession,
  onNewSessionForWorkspace,
  onNewSessionForTaskWorkspace,
  onImportStandaloneToTask,
  onCreateTaskWorkspace,
  onRenameTaskWorkspace,
  onManageTaskWorkspaceTags,
  onManageTaskWorkspaceWorktree,
  onToggleArchiveTaskWorkspace,
  onOpenTaskWorkspaceFolder,
  onOpenProjectFolder,
  onOpenWorkspaceTerminal,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onVerifyWorkspace,
  onRequestMoveSession,
  onOpenSettings,
  t,
}: WorkspaceRailContextMenuOptions): void {
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    const onContextMenu = (event: Event) => {
      const detail = (event as CustomEvent<ContextMenuCustomEventDetail>).detail;
      if (!detail || !detail.contextType) return;
      const targetEl =
        detail.target instanceof Element
          ? detail.target
          : detail.target instanceof Node
            ? detail.target.parentElement
            : null;

      if (detail.contextType === 'session') {
        const match = findRailSessionForElement(targetEl, sessionsByHost);
        if (!match) return;
        const taskContainer = targetEl?.closest('[data-task-ws-sessions]');
        const taskId = taskContainer?.getAttribute('data-task-ws-sessions') ?? '';
        const tw = taskId ? taskWorkspaceById.get(taskId) : undefined;
        const wsContainer = targetEl?.closest('[data-ws-card-sessions]');
        const wsKey = wsContainer?.getAttribute('data-ws-card-sessions') ?? '';
        const wsNode = wsKey ? projectNodeByKey.get(wsKey) : undefined;
        const sessionItems = buildWorkspaceSessionContextMenuItems({
          hostId: match.hostId,
          session: match.session,
          selectedHostId,
          selectedSessionId,
          unread,
          sessionContextHandlers,
          onOpenSession:
            tw && onSelectTaskSession
              ? (_hostId, session) => onSelectTaskSession(tw, session)
              : wsNode && onSelectSession
                ? (_hostId, session) => onSelectSession(wsNode, session)
                : sessionContextHandlers?.onOpenSession,
          t,
        });
        if (onRequestMoveSession) {
          sessionItems.push({
            id: 'session-move-to-task',
            label: t('workspace.move.menuLabel'),
            icon: 'folder-open',
            onSelect: () => onRequestMoveSession({
              hostId: match.hostId,
              sessionId: match.session.id,
              provider: match.session.provider ?? 'codex',
              cwd: match.session.cwd ?? tw?.worktreePath ?? wsNode?.cwd ?? null,
              sourceTaskId: tw?.id ?? null,
              title: match.session.customTitle || match.session.title,
            }),
          });
        }
        detail.setItems(sessionItems);
        return;
      }

      if (!detail.contextId) return;

      if (detail.contextType === 'task-workspace') {
        const tw = taskWorkspaceById.get(detail.contextId);
        if (!tw) return;
        const host = hostById.get(tw.hostId);
        const isLocal = host?.kind === 'local';
        const dir = tw.worktreePath || tw.projectCwd;
        detail.setItems(
          buildWorkspaceContextMenuItems({
            archived: tw.archived,
            canOpenFolder: Boolean(isLocal && dir),
            canCreateWorktree: Boolean(isLocal && tw.projectCwd),
            canCopyPath: Boolean(dir),
            t,
            handlers: {
              onNewChat: onNewSessionForTaskWorkspace
                ? () => onNewSessionForTaskWorkspace(tw)
                : undefined,
              onImportStandaloneSessions: onImportStandaloneToTask
                ? () => onImportStandaloneToTask(tw)
                : undefined,
              onOpenFolder: onOpenTaskWorkspaceFolder
                ? () => onOpenTaskWorkspaceFolder(tw)
                : undefined,
              onCopyPath: dir
                ? () => {
                    void desktopBridge.copyText(dir).catch(() => {});
                  }
                : undefined,
              onRename: onRenameTaskWorkspace ? () => onRenameTaskWorkspace(tw) : undefined,
              onManageTags: onManageTaskWorkspaceTags
                ? () => onManageTaskWorkspaceTags(tw)
                : undefined,
              onManageWorktree: onManageTaskWorkspaceWorktree
                ? () => onManageTaskWorkspaceWorktree(tw)
                : undefined,
              onCreateWorktree: onCreateTaskWorkspace
                ? () =>
                    onCreateTaskWorkspace({
                      hostId: tw.hostId,
                      projectCwd: tw.projectCwd,
                      projectName: tw.title,
                      defaultWorktree: true,
                    })
                : undefined,
              onToggleArchive: onToggleArchiveTaskWorkspace
                ? () => onToggleArchiveTaskWorkspace(tw, !tw.archived)
                : undefined,
            },
          }),
        );
        return;
      }

      if (detail.contextType === 'project-workspace') {
        const ws = projectNodeByKey.get(detail.contextId);
        if (!ws) return;
        const host = hostById.get(ws.hostId);
        detail.setItems(
          buildProjectWorkspaceContextMenuItems(
            host,
            ws,
            {
              onNewChat: () => onNewSessionForWorkspace(ws),
              onNewTaskWorkspace:
                ws.cwd && onCreateTaskWorkspace
                  ? () =>
                      onCreateTaskWorkspace({
                        hostId: ws.hostId,
                        projectCwd: ws.cwd!,
                        projectName: ws.name,
                      })
                  : undefined,
              onNewTerminal: onOpenWorkspaceTerminal
                ? () => onOpenWorkspaceTerminal(ws)
                : undefined,
              onOpenFolder:
                ws.cwd && onOpenProjectFolder
                  ? () => onOpenProjectFolder(ws.hostId, ws.cwd!)
                  : undefined,
              onCopyPath: ws.cwd
                ? () => {
                    void desktopBridge.copyText(ws.cwd!).catch(() => {});
                  }
                : undefined,
              onVerifyPath: ws.workspaceId
                ? () => {
                    if (onVerifyWorkspace) onVerifyWorkspace(ws.workspaceId!);
                    else void verifyWorkspaceAndRefresh(ws.workspaceId!).catch(() => {});
                  }
                : undefined,
              onTogglePin:
                ws.workspaceId && onToggleWorkspacePin
                  ? () => onToggleWorkspacePin(ws, !ws.pinned)
                  : undefined,
              onManageInSettings: onOpenSettings,
              onCreateWorktree:
                ws.cwd && onCreateTaskWorkspace
                  ? () =>
                      onCreateTaskWorkspace({
                        hostId: ws.hostId,
                        projectCwd: ws.cwd!,
                        projectName: ws.name,
                        defaultWorktree: true,
                      })
                  : undefined,
              onRequestArchive:
                ws.workspaceId && onRequestArchiveWorkspace
                  ? () => onRequestArchiveWorkspace(ws)
                  : undefined,
            },
            t,
          ),
        );
      }
    };
    aside.addEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
    return () => aside.removeEventListener(SOVREL_CONTEXT_MENU_EVENT, onContextMenu);
  }, [
    asideRef,
    hostById,
    onCreateTaskWorkspace,
    onManageTaskWorkspaceTags,
    onManageTaskWorkspaceWorktree,
    onNewSessionForTaskWorkspace,
    onImportStandaloneToTask,
    onNewSessionForWorkspace,
    onOpenProjectFolder,
    onOpenSettings,
    onOpenTaskWorkspaceFolder,
    onOpenWorkspaceTerminal,
    onRenameTaskWorkspace,
    onRequestArchiveWorkspace,
    onSelectSession,
    onSelectTaskSession,
    onToggleArchiveTaskWorkspace,
    onToggleWorkspacePin,
    onVerifyWorkspace,
    onRequestMoveSession,
    projectNodeByKey,
    selectedHostId,
    selectedSessionId,
    sessionContextHandlers,
    sessionsByHost,
    t,
    taskWorkspaceById,
    unread,
  ]);
}
