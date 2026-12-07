import type { ContextMenuItem } from './contextMenu';
import type { Translator } from '../i18n/store';

export const TASK_WORKSPACE_KEY_PREFIX = 'task:';

export function taskWorkspaceKeyFor(hostId: string, taskWorkspaceId: string): string {
  return `${hostId}::${TASK_WORKSPACE_KEY_PREFIX}${taskWorkspaceId}`;
}

export function parseTaskWorkspaceKey(
  workspaceKey: string | null | undefined,
): { hostId: string; taskWorkspaceId: string } | null {
  if (!workspaceKey) return null;
  const sep = workspaceKey.indexOf('::');
  if (sep <= 0) return null;
  const hostId = workspaceKey.slice(0, sep);
  const rest = workspaceKey.slice(sep + 2);
  if (!rest.startsWith(TASK_WORKSPACE_KEY_PREFIX)) return null;
  const taskWorkspaceId = rest.slice(TASK_WORKSPACE_KEY_PREFIX.length);
  if (!hostId || !taskWorkspaceId) return null;
  return { hostId, taskWorkspaceId };
}

export interface WorkspaceContextMenuHandlers {
  onNewChat?: () => void;
  onNewTaskWorkspace?: () => void;
  onOpenFolder?: () => void;
  onRename?: () => void;
  onManageTags?: () => void;
  onCreateWorktree?: () => void;
  onToggleArchive?: () => void;
}

export interface BuildWorkspaceContextMenuOptions {
  archived?: boolean;
  canOpenFolder?: boolean;
  canCreateWorktree?: boolean;
  handlers: WorkspaceContextMenuHandlers;
  t: Translator['t'];
}

export function buildWorkspaceContextMenuItems({
  archived = false,
  canOpenFolder = true,
  canCreateWorktree = true,
  handlers,
  t,
}: BuildWorkspaceContextMenuOptions): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];

  if (handlers.onNewChat) {
    items.push({
      id: 'workspace-new-chat',
      label: t('workspace.contextMenu.newChat'),
      shortcut: 'Ctrl+N',
      icon: 'message',
      onSelect: () => handlers.onNewChat?.(),
    });
  }

  if (handlers.onNewTaskWorkspace) {
    items.push({
      id: 'workspace-new-task-workspace',
      label: t('workspace.contextMenu.newTaskWorkspace'),
      icon: 'folder',
      onSelect: () => handlers.onNewTaskWorkspace?.(),
    });
  }

  if (items.length > 0) {
    items.push({ kind: 'separator', id: 'workspace-primary-sep' });
  }

  if (handlers.onOpenFolder) {
    items.push({
      id: 'workspace-open-folder',
      label: t('workspace.contextMenu.openFolder'),
      icon: 'folder-open',
      disabled: !canOpenFolder,
      onSelect: () => handlers.onOpenFolder?.(),
    });
  }

  if (handlers.onRename) {
    items.push({
      id: 'workspace-rename',
      label: t('workspace.contextMenu.rename'),
      shortcut: 'F2',
      icon: 'pencil',
      onSelect: () => handlers.onRename?.(),
    });
  }

  if (handlers.onManageTags) {
    items.push({
      id: 'workspace-manage-tags',
      label: t('workspace.contextMenu.manageTags'),
      shortcut: 'T',
      icon: 'tag',
      onSelect: () => handlers.onManageTags?.(),
    });
  }

  if (handlers.onCreateWorktree || handlers.onToggleArchive) {
    items.push({ kind: 'separator', id: 'workspace-lifecycle-sep' });
  }

  if (handlers.onCreateWorktree) {
    items.push({
      id: 'workspace-create-worktree',
      label: t('workspace.contextMenu.createWorktree'),
      icon: 'git-branch',
      disabled: !canCreateWorktree,
      onSelect: () => handlers.onCreateWorktree?.(),
    });
  }

  if (handlers.onToggleArchive) {
    items.push({
      id: 'workspace-toggle-archive',
      label: archived
        ? t('workspace.contextMenu.unarchive')
        : t('workspace.contextMenu.archive'),
      shortcut: 'Delete',
      icon: archived ? 'archive-restore' : 'archive',
      danger: !archived,
      onSelect: () => handlers.onToggleArchive?.(),
    });
  }

  return items;
}
