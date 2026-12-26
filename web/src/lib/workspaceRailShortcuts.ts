import type { TaskWorkspace } from './api';
import type { PaseoWorkspaceNode } from './projectGroups';
import { desktopBridge } from './desktop';
import { isTextEditableElement, matchContextMenuShortcut } from './contextMenu';

export type WorkspaceShortcutAction =
  | 'new-chat'
  | 'new-terminal'
  | 'copy-path'
  | 'verify-path'
  | 'rename'
  | 'manage-tags'
  | 'toggle-pin'
  | 'toggle-archive';

const SHORTCUT_MAP: ReadonlyArray<[WorkspaceShortcutAction, string]> = [
  ['copy-path', 'Ctrl+Shift+C'],
  ['new-terminal', 'Ctrl+Shift+T'],
  ['new-chat', 'Ctrl+N'],
  ['rename', 'F2'],
  ['toggle-archive', 'Delete'],
  ['manage-tags', 'T'],
  ['toggle-pin', 'P'],
  ['verify-path', 'V'],
];

export function resolveWorkspaceKeyboardAction(
  event: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    target?: EventTarget | null;
  },
  options: { allowSingleKey?: boolean } = {},
): WorkspaceShortcutAction | null {
  if (event.target && isTextEditableElement(event.target)) return null;
  const allowSingleKey = options.allowSingleKey !== false;
  for (const [action, shortcut] of SHORTCUT_MAP) {
    if (!allowSingleKey && !shortcut.includes('+') && !/^F\d+$|^Delete$/i.test(shortcut)) {
      continue;
    }
    if (matchContextMenuShortcut(event, shortcut)) return action;
  }
  return null;
}

export function findWorkspaceKeyForElement(target: Element | null): string | null {
  const row = target?.closest('[data-workspace-card],[data-workspace-key]');
  if (!row) return null;
  return (
    row.getAttribute('data-workspace-card') ||
    row.getAttribute('data-workspace-key') ||
    null
  );
}

export function findTaskWorkspaceIdForElement(target: Element | null): string | null {
  const row = target?.closest('[data-task-workspace-id]');
  return row?.getAttribute('data-task-workspace-id') || null;
}

export function dispatchWorkspaceRailKeyDown(
  event: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    target: EventTarget | null;
    preventDefault: () => void;
  },
  deps: {
    selectedWorkspaceKey: string | null;
    projectNodeByKey: ReadonlyMap<string, PaseoWorkspaceNode>;
    taskWorkspaceById: ReadonlyMap<string, TaskWorkspace>;
    onNewSessionForWorkspace: (node: PaseoWorkspaceNode) => void;
    onNewSessionForTaskWorkspace?: (workspace: TaskWorkspace) => void;
    onRenameTaskWorkspace?: (workspace: TaskWorkspace) => void;
    onManageTaskWorkspaceTags?: (workspace: TaskWorkspace) => void;
    onToggleArchiveTaskWorkspace?: (workspace: TaskWorkspace, archived: boolean) => void;
    onOpenWorkspaceTerminal?: (node: PaseoWorkspaceNode) => void;
    onVerifyWorkspace?: (workspaceId: string) => void;
    onTogglePin?: (node: PaseoWorkspaceNode, pinned: boolean) => void;
    onRequestArchive?: (node: PaseoWorkspaceNode) => void;
  },
): boolean {
  const action = resolveWorkspaceKeyboardAction(event, { allowSingleKey: true });
  if (!action) return false;
  const targetEl = event.target instanceof Element ? event.target : null;
  const taskId = findTaskWorkspaceIdForElement(targetEl);
  if (taskId) {
    const tw = deps.taskWorkspaceById.get(taskId);
    if (!tw) return false;
    if (action === 'new-chat' && deps.onNewSessionForTaskWorkspace) {
      event.preventDefault();
      deps.onNewSessionForTaskWorkspace(tw);
      return true;
    }
    if (action === 'rename' && deps.onRenameTaskWorkspace) {
      event.preventDefault();
      deps.onRenameTaskWorkspace(tw);
      return true;
    }
    if (action === 'manage-tags' && deps.onManageTaskWorkspaceTags) {
      event.preventDefault();
      deps.onManageTaskWorkspaceTags(tw);
      return true;
    }
    if (action === 'toggle-archive' && deps.onToggleArchiveTaskWorkspace) {
      event.preventDefault();
      deps.onToggleArchiveTaskWorkspace(tw, !tw.archived);
      return true;
    }
    if (action === 'copy-path' && (tw.worktreePath || tw.projectCwd)) {
      event.preventDefault();
      void desktopBridge.copyText(tw.worktreePath || tw.projectCwd);
      return true;
    }
    return false;
  }
  const wsKey = findWorkspaceKeyForElement(targetEl) ?? deps.selectedWorkspaceKey;
  const node = wsKey ? deps.projectNodeByKey.get(wsKey) : undefined;
  if (!node) return false;
  if (action === 'new-chat') {
    event.preventDefault();
    deps.onNewSessionForWorkspace(node);
    return true;
  }
  if (action === 'copy-path' && node.cwd) {
    event.preventDefault();
    void desktopBridge.copyText(node.cwd);
    return true;
  }
  if (action === 'new-terminal' && deps.onOpenWorkspaceTerminal) {
    event.preventDefault();
    deps.onOpenWorkspaceTerminal(node);
    return true;
  }
  if (action === 'verify-path' && node.workspaceId && deps.onVerifyWorkspace) {
    event.preventDefault();
    deps.onVerifyWorkspace(node.workspaceId);
    return true;
  }
  if (action === 'toggle-pin' && node.workspaceId && deps.onTogglePin) {
    event.preventDefault();
    deps.onTogglePin(node, node.pinned !== true);
    return true;
  }
  if (action === 'toggle-archive' && node.workspaceId && deps.onRequestArchive) {
    event.preventDefault();
    deps.onRequestArchive(node);
    return true;
  }
  return false;
}
