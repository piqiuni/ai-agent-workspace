import { useEffect, useMemo, useRef, useState } from 'react';
import type { Host, ServiceInfo, SessionSummary } from '../../lib/api';
import {
  WORKSPACE_TABS_SAVE_DEBOUNCE_MS,
  activeWorkspaceTabId,
  emptyWorkspaceTabsState,
  loadWorkspaceTabs,
  reduceWorkspaceTabs,
  saveWorkspaceTabs,
  workspaceTabShortcut,
  workspaceTabValidityMap,
  workspaceTabViews,
  type WorkspaceTabShortcutAction,
  type WorkspaceTabValidityMap,
  type WorkspaceTabView,
  type WorkspaceTabsAction,
  type WorkspaceTabsState,
  type WorkspaceTab,
} from '../../lib/workspaceTabs';

export interface UseWorkspaceTabsOptions {
  userId: string | null;
  hosts?: readonly Host[];
  sessions?: readonly SessionSummary[] | ReadonlyMap<string, readonly SessionSummary[]>;
  services?: readonly ServiceInfo[];
  /** Dialogs and command palettes suppress global tab shortcuts. */
  modalOpen?: boolean;
  /** Ctrl+T / Alt+N need an upstream session-creation flow. */
  onNewTab?: () => void;
  /**
   * A terminal tab owns a provider process. Closing it must stop that process
   * before the tab identity is removed, so callers can provide the owning
   * surface's stop action here.
   */
  stopTab?: (tab: WorkspaceTab) => void | Promise<void>;
  shortcuts?: boolean;
}

export interface WorkspaceTabsController {
  state: WorkspaceTabsState;
  tabs: WorkspaceTabView[];
  closedTabs: WorkspaceTabView[];
  validity: WorkspaceTabValidityMap;
  activeId: string | null;
  activeTab: WorkspaceTabView | null;
  openAgent: (hostId: string, sessionId: string) => void;
  openTerminal: (hostId: string, sessionId: string) => void;
  openService: (hostId: string, serviceId: string) => void;
  select: (id: string) => void;
  close: (id?: string) => void;
  cycle: (direction: 1 | -1) => void;
  reopen: (id?: string) => void;
  touch: (id: string) => void;
  deactivate: () => void;
  shortcut: (action: WorkspaceTabShortcutAction) => void;
}

/**
 * Owns horizontal workspace-tab state for ConsoleView slice 2B. This hook does
 * not render or reorder the console; it persists canonical identities, injects
 * inventory validity, and translates the global shortcut contract.
 */
export function useWorkspaceTabs(options: UseWorkspaceTabsOptions): WorkspaceTabsController {
  const userId = options.userId;
  const [state, setState] = useState<WorkspaceTabsState>(() =>
    userId ? loadWorkspaceTabs(userId) : emptyWorkspaceTabsState(),
  );
  const loadedUserId = useRef(userId);

  useEffect(() => {
    if (loadedUserId.current === userId) return;
    loadedUserId.current = userId;
    setState(userId ? loadWorkspaceTabs(userId) : emptyWorkspaceTabsState());
  }, [userId]);

  // Every state change schedules one save. A rapid tab switch therefore
  // produces a single write 150ms after the last interaction.
  useEffect(() => {
    if (!userId) return;
    const timer = window.setTimeout(
      () => saveWorkspaceTabs(userId, state),
      WORKSPACE_TABS_SAVE_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [userId, state]);

  const validity = useMemo(
    () =>
      workspaceTabValidityMap(
        [...state.tabs, ...state.closed],
        {
          hosts: options.hosts,
          sessions: options.sessions,
          services: options.services,
        },
      ),
    [state, options.hosts, options.sessions, options.services],
  );

  const activeId = activeWorkspaceTabId(state, validity);
  const tabs = workspaceTabViews(state.tabs, validity);
  const closedTabs = workspaceTabViews(state.closed, validity);
  const activeTab = tabs.find((tab) => tab.tab.id === activeId) ?? null;

  const dispatch = (action: WorkspaceTabsAction) => {
    setState((current) => reduceWorkspaceTabs(current, action, validity));
  };
  const openAgent = (hostId: string, sessionId: string) =>
    dispatch({ type: 'openAgent', hostId, sessionId });
  const openTerminal = (hostId: string, sessionId: string) =>
    dispatch({ type: 'openTerminal', hostId, sessionId });
  const openService = (hostId: string, serviceId: string) =>
    dispatch({ type: 'openService', hostId, serviceId });
  const select = (id: string) => {
    setState((current) => {
      const selected = reduceWorkspaceTabs(current, { type: 'select', id }, validity);
      return reduceWorkspaceTabs(selected, { type: 'touch', id }, validity);
    });
  };
  const close = (id?: string) => {
    const target = id ?? activeId;
    if (!target) return;
    const tab = state.tabs.find((entry) => entry.id === target) ?? null;
    if (!tab) return;
    const remove = () => dispatch({ type: 'close', id: target });
    if (!options.stopTab) {
      remove();
      return;
    }
    void Promise.resolve(options.stopTab(tab))
      .catch(() => undefined)
      .finally(remove);
  };
  const cycle = (direction: 1 | -1) => dispatch({ type: 'cycle', direction });
  const reopen = (id?: string) => dispatch({ type: 'reopen', id });
  const touch = (id: string) => dispatch({ type: 'touch', id });
  const deactivate = () => dispatch({ type: 'deactivate' });

  const shortcut = (action: WorkspaceTabShortcutAction) => {
    if (action === 'cycle-next') cycle(1);
    else if (action === 'cycle-prev') cycle(-1);
    else if (action === 'close') close();
    else if (action === 'open-agent') options.onNewTab?.();
    else if (action === 'reopen') reopen();
  };

  useEffect(() => {
    if (options.shortcuts === false) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const action = workspaceTabShortcut({
        key: event.key,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        altKey: event.altKey,
        modalOpen: options.modalOpen,
      });
      if (!action) return;
      event.preventDefault();
      if (action === 'cycle-next') {
        setState((current) =>
          reduceWorkspaceTabs(current, { type: 'cycle', direction: 1 }, validity),
        );
      } else if (action === 'cycle-prev') {
        setState((current) =>
          reduceWorkspaceTabs(current, { type: 'cycle', direction: -1 }, validity),
        );
      } else if (action === 'close') {
        close();
      } else if (action === 'reopen') {
        setState((current) => reduceWorkspaceTabs(current, { type: 'reopen' }, validity));
      } else {
        options.onNewTab?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [options.modalOpen, options.onNewTab, options.shortcuts, options.stopTab, validity]);

  return {
    state,
    tabs,
    closedTabs,
    validity,
    activeId,
    activeTab,
    openAgent,
    openTerminal,
    openService,
    select,
    close,
    cycle,
    reopen,
    touch,
    deactivate,
    shortcut,
  };
}
