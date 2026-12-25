import { useEffect, type RefObject } from 'react';
import type { Host, TaskWorkspace } from '../../lib/api';
import {
  SOVREL_CONTEXT_MENU_EVENT,
  type ContextMenuCustomEventDetail,
} from '../../lib/contextMenu';
import { desktopBridge } from '../../lib/desktop';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import {
  buildProjectWorkspaceContextMenuItems,
  buildWorkspaceContextMenuItems,
} from '../../lib/workspaceContextMenu';
import { verifyWorkspaceAndRefresh } from '../../lib/workspaceState';
import type { Translator } from '../../i18n/store';

export interface WorkspaceRailContextMenuOptions {
  asideRef: RefObject<HTMLElement | null>;
  hostById: ReadonlyMap<string, Host>;
  projectNodeByKey: ReadonlyMap<string, PaseoWorkspaceNode>;
  taskWorkspaceById: ReadonlyMap<string, TaskWorkspace>;
  onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
  onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onCreateTaskWorkspace?: (input: {
    hostId: string;
    projectCwd: string;
    projectName: string;
    defaultWorktree?: boolean;
  }) => void;
  onRenameTaskWorkspace?: (workspace: TaskWorkspace) => void;
  onManageTaskWorkspaceTags?: (workspace: TaskWorkspace) => void;
  onToggleArchiveTaskWorkspace?: (workspace: TaskWorkspace, archived: boolean) => void;
  onOpenTaskWorkspaceFolder?: (workspace: TaskWorkspace) => void;
  onOpenProjectFolder?: (hostId: string, cwd: string) => void;
  onOpenWorkspaceTerminal?: (node: PaseoWorkspaceNode) => void;
  onToggleWorkspacePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
  onRequestArchiveWorkspace?: (node: PaseoWorkspaceNode) => void;
  onVerifyWorkspace?: (workspaceId: string) => void;
  onOpenSettings?: () => void;
  t: Translator['t'];
}

export function useWorkspaceRailContextMenu({
  asideRef,
  hostById,
  projectNodeByKey,
  taskWorkspaceById,
  onNewSessionForWorkspace,
  onNewSessionForTaskWorkspace,
  onCreateTaskWorkspace,
  onRenameTaskWorkspace,
  onManageTaskWorkspaceTags,
  onToggleArchiveTaskWorkspace,
  onOpenTaskWorkspaceFolder,
  onOpenProjectFolder,
  onOpenWorkspaceTerminal,
  onToggleWorkspacePin,
  onRequestArchiveWorkspace,
  onVerifyWorkspace,
  onOpenSettings,
  t,
}: WorkspaceRailContextMenuOptions): void {
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    const onContextMenu = (event: Event) => {
      const detail = (event as CustomEvent<ContextMenuCustomEventDetail>).detail;
      if (!detail || !detail.contextType || !detail.contextId) return;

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
    onNewSessionForTaskWorkspace,
    onNewSessionForWorkspace,
    onOpenProjectFolder,
    onOpenSettings,
    onOpenTaskWorkspaceFolder,
    onOpenWorkspaceTerminal,
    onRenameTaskWorkspace,
    onRequestArchiveWorkspace,
    onToggleArchiveTaskWorkspace,
    onToggleWorkspacePin,
    onVerifyWorkspace,
    projectNodeByKey,
    t,
    taskWorkspaceById,
  ]);
}
