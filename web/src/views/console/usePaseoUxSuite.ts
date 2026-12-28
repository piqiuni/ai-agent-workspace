import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type ArchivePreflightResult,
  type Host,
  type TaskWorkspace,
  type Workspace,
} from '../../lib/api';
import type { SessionMetaToast } from '../../components/SessionMetaDialogs';
import type { CommandPaletteTab } from '../../components/CommandPalette';
import type { PaseoWorkspaceNode } from '../../lib/projectGroups';
import {
  buildWorkspaceSwitcherItems,
  loadRecentWorkspaces,
  popClosedTabUndo,
  pushClosedTabUndo,
  recordWorkspaceVisit,
  resolveWorkspaceSwitcherShortcut,
  type AvailableWorkspaceDescriptor,
  type ClosedTabUndoEntry,
  type RecentWorkspaceEntry,
} from '../../lib/recentWorkspaces';
import { taskWorkspaceKeyFor } from '../../lib/workspaceContextMenu';
import { workspaceKeyFor, type WorkspaceTab } from '../../lib/workspaceTabs';
import {
  publishWorkspaceState,
  triggerBackgroundWorkspaceVerify,
} from '../../lib/workspaceState';
import { useT } from '../../i18n/store';
import { messageOf } from './sessionEvents';

export interface ArchivePreflightTarget {
  kind: 'workspace' | 'task-workspace';
  id: string;
  name: string;
}

export interface UsePaseoUxSuiteOptions {
  hosts: readonly Host[];
  workspaces: readonly Workspace[];
  taskWorkspaces: readonly TaskWorkspace[];
  activeWorkspaceKey: string | null;
  activeWorkspaceName: string;
  activeWorkspaceHostId: string | null;
  activeWorkspaceCwd: string | null;
  activeWorkspaceKind?: RecentWorkspaceEntry['kind'];
  modalOpen: boolean;
  onSelectWorkspaceByKey: (workspaceKey: string) => void;
  onReopenClosedTab: (entry: ClosedTabUndoEntry) => void;
  onRefreshProjects: () => void;
  onTaskWorkspaceUpdated: (updated: TaskWorkspace) => void;
  setError: (message: string) => void;
}

export function buildWorkspaceVisitSignature(input: {
  workspaceKey: string;
  hostId: string;
  label: string;
  hostName: string | null;
  cwd: string | null;
  kind: RecentWorkspaceEntry['kind'];
}): string {
  return [
    input.workspaceKey,
    input.hostId,
    input.label,
    input.hostName ?? '',
    input.cwd ?? '',
    input.kind ?? '',
  ].join('\0');
}

export function usePaseoUxSuite({
  hosts,
  workspaces,
  taskWorkspaces,
  activeWorkspaceKey,
  activeWorkspaceName,
  activeWorkspaceHostId,
  activeWorkspaceCwd,
  activeWorkspaceKind = null,
  modalOpen,
  onSelectWorkspaceByKey,
  onReopenClosedTab,
  onRefreshProjects,
  onTaskWorkspaceUpdated,
  setError,
}: UsePaseoUxSuiteOptions) {
  const { t } = useT();
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteTab, setCommandPaletteTab] = useState<CommandPaletteTab>('all');

  const [closedUndoStack, setClosedUndoStack] = useState<ClosedTabUndoEntry[]>([]);
  const [tabUndoToast, setTabUndoToast] = useState<SessionMetaToast | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [recentEntries, setRecentEntries] = useState<RecentWorkspaceEntry[]>(() =>
    loadRecentWorkspaces(),
  );
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherIndex, setSwitcherIndex] = useState(0);

  const [preflightTarget, setPreflightTarget] = useState<ArchivePreflightTarget | null>(null);
  const [preflightResult, setPreflightResult] = useState<ArchivePreflightResult | null>(null);
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [preflightBusy, setPreflightBusy] = useState(false);
  const [preflightError, setPreflightError] = useState('');

  const hostNames = useMemo(() => new Map(hosts.map((h) => [h.id, h.name])), [hosts]);
  const activeHostName = activeWorkspaceHostId ? (hostNames.get(activeWorkspaceHostId) ?? null) : null;
  const lastVisitSignatureRef = useRef<string | null>(null);

  // Track MRU workspace visits per device without looping on host array identity.
  useEffect(() => {
    if (!activeWorkspaceKey || !activeWorkspaceHostId) {
      lastVisitSignatureRef.current = null;
      return;
    }
    const label = activeWorkspaceName || activeWorkspaceKey;
    const signature = buildWorkspaceVisitSignature({
      workspaceKey: activeWorkspaceKey,
      hostId: activeWorkspaceHostId,
      label,
      hostName: activeHostName,
      cwd: activeWorkspaceCwd,
      kind: activeWorkspaceKind,
    });
    if (lastVisitSignatureRef.current === signature) return;
    lastVisitSignatureRef.current = signature;
    const updated = recordWorkspaceVisit({
      workspaceKey: activeWorkspaceKey,
      hostId: activeWorkspaceHostId,
      label,
      hostName: activeHostName,
      cwd: activeWorkspaceCwd,
      kind: activeWorkspaceKind,
    });
    setRecentEntries(updated);
  }, [
    activeWorkspaceKey,
    activeWorkspaceHostId,
    activeWorkspaceName,
    activeWorkspaceCwd,
    activeWorkspaceKind,
    activeHostName,
  ]);

  const availableDescriptors = useMemo<AvailableWorkspaceDescriptor[]>(() => {
    const list: AvailableWorkspaceDescriptor[] = [];
    for (const ws of workspaces) {
      const name =
        ws.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).at(-1) || ws.cwd;
      list.push({
        workspaceKey: workspaceKeyFor(ws.hostId, ws.cwd),
        hostId: ws.hostId,
        label: name,
        hostName: hostNames.get(ws.hostId) ?? null,
        cwd: ws.cwd,
        kind: ws.projectId === null ? 'standalone' : ws.kind,
        pinned: ws.pinned === true,
        archived: ws.archived === true,
      });
    }
    for (const tw of taskWorkspaces) {
      list.push({
        workspaceKey: taskWorkspaceKeyFor(tw.hostId, tw.id),
        hostId: tw.hostId,
        label: tw.title,
        hostName: hostNames.get(tw.hostId) ?? null,
        cwd: tw.worktreePath || tw.projectCwd,
        kind: tw.worktreePath ? 'worktree' : 'task',
        pinned: tw.pinned,
        archived: tw.archived,
      });
    }
    return list;
  }, [hosts, workspaces, taskWorkspaces, hostNames]);

  const switcherItems = useMemo(
    () => buildWorkspaceSwitcherItems(recentEntries, availableDescriptors),
    [recentEntries, availableDescriptors],
  );

  const commitSwitcherSelection = useCallback(
    (entry: RecentWorkspaceEntry | undefined) => {
      setSwitcherOpen(false);
      if (entry) onSelectWorkspaceByKey(entry.workspaceKey);
    },
    [onSelectWorkspaceByKey],
  );

  // Arc-style Ctrl+Tab / Alt+` recent-workspace floating switcher.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (switcherOpen) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          setSwitcherOpen(false);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          commitSwitcherSelection(switcherItems[switcherIndex]);
          return;
        }
        if (event.key === 'ArrowDown' || (event.key === 'Tab' && !event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
          if (switcherItems.length > 0) {
            setSwitcherIndex((idx) => (idx + 1) % switcherItems.length);
          }
          return;
        }
        if (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)) {
          event.preventDefault();
          event.stopPropagation();
          if (switcherItems.length > 0) {
            setSwitcherIndex((idx) => (idx - 1 + switcherItems.length) % switcherItems.length);
          }
          return;
        }
      }

      const action = resolveWorkspaceSwitcherShortcut(event, { modalOpen });
      if (!action || switcherItems.length < 2) return;
      event.preventDefault();
      event.stopPropagation();
      if (!switcherOpen) {
        setSwitcherOpen(true);
        setSwitcherIndex(action === 'prev' ? switcherItems.length - 1 : 1);
      } else {
        setSwitcherIndex((idx) =>
          action === 'prev'
            ? (idx - 1 + switcherItems.length) % switcherItems.length
            : (idx + 1) % switcherItems.length,
        );
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (!switcherOpen) return;
      if (event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') {
        commitSwitcherSelection(switcherItems[switcherIndex]);
      }
    };
    const onBlur = () => setSwitcherOpen(false);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [commitSwitcherSelection, modalOpen, switcherIndex, switcherItems, switcherOpen]);

  const undoClosedTab = useCallback(
    (entryId?: string) => {
      setClosedUndoStack((stack) => {
        const { entry, nextStack } = popClosedTabUndo(stack, entryId);
        if (entry) onReopenClosedTab(entry);
        return nextStack;
      });
      setTabUndoToast(null);
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    },
    [onReopenClosedTab],
  );

  const recordClosedTab = useCallback(
    (workspaceKey: string | null, tab: WorkspaceTab, title: string) => {
      const key = workspaceKey || workspaceKeyFor(tab.hostId, null);
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const entry: ClosedTabUndoEntry = { id, workspaceKey: key, tab, title, closedAt: Date.now() };
      setClosedUndoStack((stack) => pushClosedTabUndo(stack, entry));
      setTabUndoToast({
        id: Date.now(),
        message: t('workspace.tabUndo.closedToast', { title }),
        undoLabel: t('workspace.tabUndo.undoAction'),
        onUndo: () => undoClosedTab(id),
      });
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => {
        setTabUndoToast(null);
        toastTimerRef.current = null;
      }, 6000);
    },
    [t, undoClosedTab],
  );

  // Global Ctrl+Shift+T fallback across workspaces when toast stack has an entry.
  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
  }, []);

  const openCommandPalette = useCallback((tab: CommandPaletteTab = 'all') => {
    setCommandPaletteTab(tab);
    setCommandPaletteOpen(true);
  }, []);

  const toggleCommandPalette = useCallback(() => {
    setCommandPaletteTab('all');
    setCommandPaletteOpen((open) => !open);
  }, []);

  const toggleArchivedPalette = useCallback(() => {
    setCommandPaletteOpen((open) => {
      if (open && commandPaletteTab === 'archived') return false;
      setCommandPaletteTab('archived');
      return true;
    });
  }, [commandPaletteTab]);

  const requestArchiveWithPreflight = useCallback(async (target: ArchivePreflightTarget) => {
    setPreflightTarget(target);
    setPreflightResult(null);
    setPreflightError('');
    setPreflightLoading(true);
    try {
      const res =
        target.kind === 'workspace'
          ? await api.archivePreflightWorkspace(target.id)
          : await api.archivePreflightTaskWorkspace(target.id);
      setPreflightResult(res.preflight);
    } catch (cause) {
      setPreflightError(messageOf(cause, t('workspace.archivePreflight.unknownGitWarning')));
    } finally {
      setPreflightLoading(false);
    }
  }, [t]);

  const confirmArchive = useCallback(async () => {
    if (!preflightTarget) return;
    setPreflightBusy(true);
    setPreflightError('');
    try {
      if (preflightTarget.kind === 'workspace') {
        const res = await api.updateWorkspaceLifecycle(preflightTarget.id, {
          archived: true,
          confirmArchive: true,
        });
        publishWorkspaceState({ source: 'mutation', workspaceId: res.workspace.id, workspace: res.workspace });
        onRefreshProjects();
      } else if (preflightTarget.kind === 'task-workspace') {
        const res = await api.updateTaskWorkspace(preflightTarget.id, { archived: true });
        onTaskWorkspaceUpdated(res.taskWorkspace);
      }
      setPreflightTarget(null);
      setPreflightResult(null);
    } catch (cause) {
      setPreflightError(messageOf(cause, t('workspace.taskDialog.errorUpdate')));
    } finally {
      setPreflightBusy(false);
    }
  }, [onRefreshProjects, onTaskWorkspaceUpdated, preflightTarget, t]);

  const toggleWorkspacePin = useCallback(
    async (node: PaseoWorkspaceNode, pinned: boolean) => {
      if (!node.workspaceId) return;
      try {
        const res = await api.updateWorkspaceLifecycle(node.workspaceId, { pinned });
        publishWorkspaceState({ source: 'mutation', workspaceId: res.workspace.id, workspace: res.workspace });
      } catch (cause) {
        setError(messageOf(cause, t('workspace.taskDialog.errorUpdate')));
      }
    },
    [setError, t],
  );

  const restoreWorkspace = useCallback(
    async (workspace: Workspace) => {
      try {
        const res = await api.updateWorkspaceLifecycle(workspace.id, { archived: false });
        publishWorkspaceState({ source: 'mutation', workspaceId: res.workspace.id, workspace: res.workspace });
        onRefreshProjects();
      } catch (cause) {
        setError(messageOf(cause, t('workspace.taskDialog.errorUpdate')));
      }
    },
    [onRefreshProjects, setError, t],
  );

  const createStandaloneWorkspace = useCallback(
    async (hostId: string) => {
      try {
        const res = await api.createStandaloneWorkspace({ hostId });
        publishWorkspaceState({ source: 'mutation', workspaceId: res.workspace.id, workspace: res.workspace });
        void triggerBackgroundWorkspaceVerify(
          res.workspace,
          hosts.find((entry) => entry.id === hostId),
        );
        onRefreshProjects();
      } catch (cause) {
        setError(messageOf(cause, t('workspace.taskDialog.errorCreate')));
      }
    },
    [hosts, onRefreshProjects, setError, t],
  );

  return {
    commandPaletteOpen,
    commandPaletteTab,
    setCommandPaletteOpen,
    openCommandPalette,
    toggleCommandPalette,
    toggleArchivedPalette,
    tabUndoToast,
    dismissTabUndoToast: () => setTabUndoToast(null),
    closedUndoStack,
    recordClosedTab,
    undoClosedTab,
    switcherOpen,
    switcherItems,
    switcherIndex,
    setSwitcherIndex,
    commitSwitcherSelection,
    closeSwitcher: () => setSwitcherOpen(false),
    preflightTarget,
    preflightResult,
    preflightLoading,
    preflightBusy,
    preflightError,
    requestArchiveWithPreflight,
    confirmArchive,
    cancelArchive: () => {
      setPreflightTarget(null);
      setPreflightResult(null);
      setPreflightError('');
    },
    toggleWorkspacePin,
    restoreWorkspace,
    createStandaloneWorkspace,
  };
}
