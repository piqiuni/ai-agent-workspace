import type { Host } from './api';
import type { ContextMenuItem } from './contextMenu';
import type { PaseoWorkspaceNode } from './projectGroups';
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

export interface WorkspaceContextCapabilities {
  canOpenFolder: boolean;
  canCreateWorktree: boolean;
  canOpenTerminal: boolean;
  canVerifyPath: boolean;
  canCopyPath: boolean;
}

/**
 * Evaluates host reachability and remote capability gates for workspace
 * context menu actions. Remote hosts disable local-only actions (Open folder,
 * Create worktree), while offline/auth-required/unsupported hosts gate
 * Verify path and New terminal.
 */
export function resolveWorkspaceContextCapabilities(
  host: Host | undefined,
  ws: Pick<PaseoWorkspaceNode, 'cwd' | 'workspaceId'>,
): WorkspaceContextCapabilities {
  const hasCwd = Boolean(ws.cwd && ws.cwd.trim());
  const isLocal = host?.kind === 'local';
  const hostEnabled = Boolean(host && host.enabled !== false && host.status !== 'disabled');
  const hostReachable = Boolean(
    hostEnabled && host!.status !== 'offline' && host!.status !== 'auth-required',
  );
  const supportsShellAndVerify = Boolean(
    host && (host.kind === 'local' || host.kind === 'ssh'),
  );
  return {
    canOpenFolder: Boolean(isLocal && hasCwd),
    canCreateWorktree: Boolean(isLocal && hasCwd),
    canOpenTerminal: Boolean(hostReachable && supportsShellAndVerify),
    canVerifyPath: Boolean(ws.workspaceId && hostReachable && supportsShellAndVerify),
    canCopyPath: hasCwd,
  };
}

export interface WorkspaceContextMenuHandlers {
  onNewChat?: () => void;
  onImportStandaloneSessions?: () => void;
  onNewTaskWorkspace?: () => void;
  onNewTerminal?: () => void;
  onOpenFolder?: () => void;
  onCopyPath?: () => void;
  onVerifyPath?: () => void;
  onTogglePin?: () => void;
  onManageInSettings?: () => void;
  onRename?: () => void;
  onManageTags?: () => void;
  onManageWorktree?: () => void;
  onCreateWorktree?: () => void;
  onToggleArchive?: () => void;
}

export interface BuildWorkspaceContextMenuOptions {
  archived?: boolean;
  pinned?: boolean;
  canOpenFolder?: boolean;
  canCreateWorktree?: boolean;
  canOpenTerminal?: boolean;
  canVerifyPath?: boolean;
  canCopyPath?: boolean;
  handlers: WorkspaceContextMenuHandlers;
  t: Translator['t'];
}

export function buildWorkspaceContextMenuItems({
  archived = false,
  pinned = false,
  canOpenFolder = true,
  canCreateWorktree = true,
  canOpenTerminal = true,
  canVerifyPath = true,
  canCopyPath = true,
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

  if (handlers.onImportStandaloneSessions) {
    items.push({
      id: 'workspace-import-standalone',
      label: t('workspace.contextMenu.importStandaloneSessions'),
      icon: 'folder-open',
      onSelect: () => handlers.onImportStandaloneSessions?.(),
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

  if (handlers.onNewTerminal) {
    items.push({
      id: 'workspace-new-terminal',
      label: t('workspace.contextMenu.newTerminal'),
      shortcut: 'Ctrl+Shift+T',
      icon: 'terminal',
      disabled: !canOpenTerminal,
      onSelect: () => handlers.onNewTerminal?.(),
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

  if (handlers.onCopyPath) {
    items.push({
      id: 'workspace-copy-path',
      label: t('workspace.contextMenu.copyPath'),
      shortcut: 'Ctrl+Shift+C',
      icon: 'copy',
      disabled: !canCopyPath,
      onSelect: () => handlers.onCopyPath?.(),
    });
  }

  if (handlers.onVerifyPath) {
    items.push({
      id: 'workspace-verify-path',
      label: t('workspace.contextMenu.verifyPath'),
      shortcut: 'V',
      icon: 'shield-check',
      disabled: !canVerifyPath,
      onSelect: () => handlers.onVerifyPath?.(),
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

  if (handlers.onTogglePin) {
    items.push({
      id: 'workspace-toggle-pin',
      label: pinned
        ? t('workspace.contextMenu.unpin')
        : t('workspace.contextMenu.pin'),
      shortcut: 'P',
      icon: pinned ? 'pin-off' : 'pin',
      onSelect: () => handlers.onTogglePin?.(),
    });
  }

  if (handlers.onManageInSettings) {
    items.push({
      id: 'workspace-manage-settings',
      label: t('workspace.contextMenu.manageInSettings'),
      icon: 'settings',
      onSelect: () => handlers.onManageInSettings?.(),
    });
  }

  if (handlers.onManageWorktree || handlers.onCreateWorktree || handlers.onToggleArchive) {
    items.push({ kind: 'separator', id: 'workspace-lifecycle-sep' });
  }

  if (handlers.onManageWorktree) {
    items.push({
      id: 'workspace-manage-worktree',
      label: t('workspace.contextMenu.manageWorktree'),
      icon: 'git-branch',
      onSelect: () => handlers.onManageWorktree?.(),
    });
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

export interface ProjectWorkspaceContextActions {
  onNewChat: () => void;
  onNewTaskWorkspace?: () => void;
  onNewTerminal?: () => void;
  onOpenFolder?: () => void;
  onCopyPath?: () => void;
  onVerifyPath?: () => void;
  onTogglePin?: () => void;
  onManageInSettings?: () => void;
  onCreateWorktree?: () => void;
  onRequestArchive?: () => void;
}

/**
 * Shared builder for right-clicking a `project` or `project-workspace` row in
 * either the standard Rail or WorkspaceOnlyRail.
 */
export function buildProjectWorkspaceContextMenuItems(
  host: Host | undefined,
  ws: PaseoWorkspaceNode,
  actions: ProjectWorkspaceContextActions,
  t: Translator['t'],
): ContextMenuItem[] {
  const caps = resolveWorkspaceContextCapabilities(host, ws);
  return buildWorkspaceContextMenuItems({
    archived: ws.archived === true,
    pinned: ws.pinned === true,
    canOpenFolder: caps.canOpenFolder,
    canCreateWorktree: caps.canCreateWorktree,
    canOpenTerminal: caps.canOpenTerminal,
    canVerifyPath: caps.canVerifyPath,
    canCopyPath: caps.canCopyPath,
    t,
    handlers: {
      onNewChat: actions.onNewChat,
      onNewTaskWorkspace: ws.cwd ? actions.onNewTaskWorkspace : undefined,
      onNewTerminal: actions.onNewTerminal,
      onOpenFolder: ws.cwd ? actions.onOpenFolder : undefined,
      onCopyPath: ws.cwd ? actions.onCopyPath : undefined,
      onVerifyPath: ws.workspaceId ? actions.onVerifyPath : undefined,
      onTogglePin: ws.workspaceId ? actions.onTogglePin : undefined,
      onManageInSettings: actions.onManageInSettings,
      onCreateWorktree: ws.cwd ? actions.onCreateWorktree : undefined,
      onToggleArchive: ws.workspaceId ? actions.onRequestArchive : undefined,
    },
  });
}
