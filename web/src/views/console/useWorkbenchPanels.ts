import { useCallback, useEffect, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { desktopBridge } from '../../lib/desktop';
import {
  RAIL_WIDTH_EVENT,
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
} from '../../lib/uiAppearancePrefs';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import type { MediaRef } from '../../lib/api';
import {
  mediaTabIdOf,
  removeMediaTab,
  removeOtherMediaTabs,
  upsertMediaTab,
} from '../../lib/mediaTabs';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import { loadWidth } from './sessionEvents';

interface MediaTabsState {
  tabs: MediaRef[];
  activeTabId: string | null;
}

const RAIL_WIDTH_MIGRATED_KEY = 'sovrel.railWidth.migratedV191';

function loadInitialRailWidth(): number {
  try {
    const migrated = desktopBridge.storage.getItem(RAIL_WIDTH_MIGRATED_KEY);
    if (!migrated) {
      const stored = desktopBridge.storage.getItem('codex.prefs.railWidth');
      if (stored === '272') {
        desktopBridge.storage.setItem('codex.prefs.railWidth', String(SIDEBAR_WIDTH_DEFAULT));
      }
      desktopBridge.storage.setItem(RAIL_WIDTH_MIGRATED_KEY, '1');
    }
  } catch {
    /* private mode */
  }
  return loadWidth(
    'codex.prefs.railWidth',
    SIDEBAR_WIDTH_DEFAULT,
    SIDEBAR_WIDTH_MIN,
    SIDEBAR_WIDTH_MAX,
  );
}

export function useWorkbenchPanels() {
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [panelMode, setPanelMode] = useState<InspectorMode>('changes');
  const [mediaTabs, setMediaTabs] = useState<MediaTabsState>({
    tabs: [],
    activeTabId: null,
  });
  const [fileOpenError, setFileOpenError] = useState('');
  const [terminalHandoff, setTerminalHandoff] = useState<
    (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null
  >(null);
  const [railWidth, setRailWidth] = useState<number>(() => loadInitialRailWidth());
  const [artifactWidth, setArtifactWidth] = useState(() =>
    loadWidth('codex.prefs.artifactWidth', 312, 260, 860),
  );
  const [resizing, setResizing] = useState<'rail' | 'artifact' | null>(null);

  useEffect(() => {
    const onRailChanged = (event: Event) => {
      const detail = (event as CustomEvent<number | undefined>).detail;
      if (typeof detail === 'number' && Number.isFinite(detail)) {
        setRailWidth(
          Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(detail))),
        );
      } else {
        setRailWidth(
          loadWidth(
            'codex.prefs.railWidth',
            SIDEBAR_WIDTH_DEFAULT,
            SIDEBAR_WIDTH_MIN,
            SIDEBAR_WIDTH_MAX,
          ),
        );
      }
    };
    window.addEventListener(RAIL_WIDTH_EVENT, onRailChanged);
    return () => window.removeEventListener(RAIL_WIDTH_EVENT, onRailChanged);
  }, []);

  const preview =
    mediaTabs.tabs.find((entry) => mediaTabIdOf(entry) === mediaTabs.activeTabId) ??
    mediaTabs.tabs.at(-1) ??
    null;

  const startResize = (side: 'rail' | 'artifact', event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const start = side === 'rail' ? railWidth : artifactWidth;
    setResizing(side);
    const move = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      const next =
        side === 'rail'
          ? Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, start + delta))
          : Math.min(860, Math.max(260, start - delta));
      if (side === 'rail') setRailWidth(next);
      else setArtifactWidth(next);
      try {
        desktopBridge.storage.setItem(
          side === 'rail' ? 'codex.prefs.railWidth' : 'codex.prefs.artifactWidth',
          String(Math.round(next)),
        );
        if (side === 'rail') {
          desktopBridge.storage.setItem(RAIL_WIDTH_MIGRATED_KEY, '1');
        }
      } catch {
        /* private mode */
      }
    };
    const stop = () => {
      setResizing(null);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  };

  const showInspector = useCallback((mode: InspectorMode) => {
    setPanelMode(mode);
    setArtifactOpen(true);
  }, []);

  const openMediaTab = useCallback((media: MediaRef) => {
    setFileOpenError('');
    setMediaTabs((current) => upsertMediaTab(current.tabs, media));
    setPanelMode('changes');
    setArtifactOpen(true);
  }, []);

  const selectMediaTab = useCallback((tabId: string) => {
    setMediaTabs((current) => {
      if (!current.tabs.some((entry) => mediaTabIdOf(entry) === tabId)) return current;
      return { ...current, activeTabId: tabId };
    });
    setPanelMode('changes');
    setArtifactOpen(true);
  }, []);

  const closeMediaTab = useCallback((tabId: string) => {
    setMediaTabs((current) => removeMediaTab(current.tabs, current.activeTabId, tabId));
  }, []);

  const closeOtherMediaTabs = useCallback((keepId: string) => {
    setMediaTabs((current) => removeOtherMediaTabs(current.tabs, keepId));
  }, []);

  const closeAllMediaTabs = useCallback(() => {
    setMediaTabs({ tabs: [], activeTabId: null });
    setFileOpenError('');
  }, []);

  const setPreview = useCallback(
    (next: MediaRef | null) => {
      if (next === null) {
        closeAllMediaTabs();
      } else {
        openMediaTab(next);
      }
    },
    [closeAllMediaTabs, openMediaTab],
  );

  const artifactMediaProps = {
    preview,
    setPreview,
    openMedia: openMediaTab,
    openMediaTabs: mediaTabs.tabs,
    activeMediaTabId: mediaTabs.activeTabId,
    fileOpenError,
    onDismissFileOpenError: () => setFileOpenError(''),
    onSelectMediaTab: selectMediaTab,
    onCloseMediaTab: closeMediaTab,
    onCloseOtherMediaTabs: closeOtherMediaTabs,
  };

  return {
    artifactOpen,
    setArtifactOpen,
    panelMode,
    setPanelMode,
    preview,
    setPreview,
    openMediaTabs: mediaTabs.tabs,
    activeMediaTabId: mediaTabs.activeTabId,
    fileOpenError,
    setFileOpenError,
    openMediaTab,
    selectMediaTab,
    closeMediaTab,
    closeOtherMediaTabs,
    closeAllMediaTabs,
    artifactMediaProps,
    terminalHandoff,
    setTerminalHandoff,
    railWidth,
    artifactWidth,
    resizing,
    startResize,
    showInspector,
    openMedia: openMediaTab,
  };
}
