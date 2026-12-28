import { useCallback, useEffect, useRef, useState } from 'react';
import { TranscriptStore, type TurnView } from '../../lib/transcriptStore';
import { MEMORY_TRIM_EVENT } from '../../lib/transcriptWindow';
import type {
  ProviderId,
  QuickWindowMode,
  QuickWindowProjectRef,
} from '../../lib/api';
import { QUICK_WINDOW_MAX_TABS, type QuickWindowTab } from './types';

export interface QuickWindowTabDefaults {
  mode: QuickWindowMode;
  project: QuickWindowProjectRef | null;
  provider: 'auto' | ProviderId;
}

let tabCounter = 0;

function createTabId(): string {
  tabCounter += 1;
  return `qw-tab-${Date.now().toString(36)}-${tabCounter}`;
}

export function createQuickWindowTab(
  defaults: QuickWindowTabDefaults,
  overrides: Partial<QuickWindowTab> = {},
): QuickWindowTab {
  return {
    id: overrides.id ?? createTabId(),
    mode: overrides.mode ?? defaults.mode,
    project: overrides.project !== undefined ? overrides.project : defaults.project,
    provider: overrides.provider ?? defaults.provider,
    profileId: overrides.profileId ?? '',
    model: overrides.model ?? '',
    effort: overrides.effort ?? '',
    session: overrides.session ?? null,
    draft: overrides.draft ?? '',
    attachments: overrides.attachments ?? [],
    sending: overrides.sending ?? false,
    warning: overrides.warning ?? '',
    error: overrides.error ?? '',
    createdAt: overrides.createdAt ?? Date.now(),
  };
}

/**
 * Release transcript stores for closed tabs and reset inactive idle tab stores
 * when Quick Window is hidden or receives a memory-trim signal.
 */
export function trimInactiveQuickWindowStores(
  stores: Map<string, TranscriptStore>,
  tabs: readonly QuickWindowTab[],
  activeTabId: string,
): number {
  const validIds = new Set(tabs.map((tab) => tab.id));
  let trimmed = 0;
  for (const key of [...stores.keys()]) {
    if (!validIds.has(key)) {
      stores.delete(key);
      trimmed += 1;
    }
  }
  for (const tab of tabs) {
    if (tab.id === activeTabId || tab.sending) continue;
    const store = stores.get(tab.id);
    if (store && store.getStructure().length > 0) {
      store.reset([]);
      trimmed += 1;
    }
  }
  return trimmed;
}

export function useQuickWindowTabs(initialDefaults: QuickWindowTabDefaults) {
  const defaultsRef = useRef<QuickWindowTabDefaults>(initialDefaults);
  defaultsRef.current = initialDefaults;

  const [tabs, setTabs] = useState<QuickWindowTab[]>(() => [
    createQuickWindowTab(initialDefaults),
  ]);
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id ?? '');
  const storesRef = useRef<Map<string, TranscriptStore>>(new Map());
  const tabsRef = useRef<QuickWindowTab[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  const [structure, setStructure] = useState<TurnView[]>([]);

  const getStore = useCallback((tabId: string): TranscriptStore => {
    let store = storesRef.current.get(tabId);
    if (!store) {
      store = new TranscriptStore();
      storesRef.current.set(tabId, store);
    }
    return store;
  }, []);

  const activeTab: QuickWindowTab =
    tabs.find((tab) => tab.id === activeTabId) ??
    tabs[0] ??
    createQuickWindowTab(initialDefaults);
  activeTabIdRef.current = activeTab.id;
  const activeStore = getStore(activeTab.id);

  useEffect(() => {
    const store = getStore(activeTab.id);
    setStructure(store.getStructure());
    store.setStructureListener((next) => setStructure(next));
    return () => {
      store.setStructureListener(null);
    };
  }, [activeTab.id, getStore]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const trim = () => {
      trimInactiveQuickWindowStores(storesRef.current, tabsRef.current, activeTabIdRef.current);
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) trim();
    };
    window.addEventListener(MEMORY_TRIM_EVENT, trim);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      window.removeEventListener(MEMORY_TRIM_EVENT, trim);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  const updateTab = useCallback(
    (tabId: string, updater: Partial<QuickWindowTab> | ((tab: QuickWindowTab) => QuickWindowTab)) => {
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== tabId) return tab;
          return typeof updater === 'function' ? updater(tab) : { ...tab, ...updater };
        }),
      );
    },
    [],
  );

  const addTab = useCallback(
    (overrides: Partial<QuickWindowTab> = {}): QuickWindowTab | null => {
      let created: QuickWindowTab | null = null;
      setTabs((prev) => {
        if (prev.length >= QUICK_WINDOW_MAX_TABS) return prev;
        created = createQuickWindowTab(defaultsRef.current, overrides);
        return [...prev, created];
      });
      if (created) {
        const nextTab = created as QuickWindowTab;
        getStore(nextTab.id).reset([]);
        setActiveTabId(nextTab.id);
      }
      return created;
    },
    [getStore],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      const store = storesRef.current.get(tabId);
      setTabs((prev) => {
        if (prev.length <= 1) {
          const fresh = createQuickWindowTab(defaultsRef.current);
          storesRef.current.delete(tabId);
          setActiveTabId(fresh.id);
          return [fresh];
        }
        const index = prev.findIndex((tab) => tab.id === tabId);
        if (index < 0) return prev;
        const next = prev.filter((tab) => tab.id !== tabId);
        storesRef.current.delete(tabId);
        if (activeTabId === tabId) {
          const neighbor = next[Math.min(index, next.length - 1)] ?? next[0];
          if (neighbor) setActiveTabId(neighbor.id);
        }
        return next;
      });
      store?.setStructureListener(null);
    },
    [activeTabId],
  );

  const cycleTab = useCallback(
    (delta: 1 | -1) => {
      setTabs((prev) => {
        if (prev.length <= 1) return prev;
        const index = Math.max(
          0,
          prev.findIndex((tab) => tab.id === activeTabId),
        );
        const nextIndex = (index + delta + prev.length) % prev.length;
        const target = prev[nextIndex];
        if (target) setActiveTabId(target.id);
        return prev;
      });
    },
    [activeTabId],
  );

  const resetTabForNewChat = useCallback(
    (tabId: string, overrides: Partial<QuickWindowTab> = {}) => {
      getStore(tabId).reset([]);
      updateTab(tabId, (tab) => ({
        ...tab,
        session: null,
        error: '',
        attachments: [],
        ...overrides,
      }));
    },
    [getStore, updateTab],
  );

  const applyDefaultsToInitialBlankTab = useCallback((defaults: QuickWindowTabDefaults) => {
    setTabs((prev) => {
      if (prev.length !== 1) return prev;
      const first = prev[0];
      if (!first || first.session || first.draft.trim() || first.attachments.length > 0) return prev;
      return [{ ...first, mode: defaults.mode, project: defaults.project, provider: defaults.provider }];
    });
  }, []);

  return {
    tabs,
    activeTab,
    activeTabId: activeTab.id,
    activeStore,
    structure,
    canAddTab: tabs.length < QUICK_WINDOW_MAX_TABS,
    getStore,
    setActiveTabId,
    updateTab,
    addTab,
    closeTab,
    cycleTab,
    resetTabForNewChat,
    applyDefaultsToInitialBlankTab,
  };
}
