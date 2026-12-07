import { useCallback, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { desktopBridge } from '../../lib/desktop';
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
  const [railWidth, setRailWidth] = useState(() =>
    loadWidth('codex.prefs.railWidth', 272, 220, 440),
  );
  const [artifactWidth, setArtifactWidth] = useState(() =>
    loadWidth('codex.prefs.artifactWidth', 312, 260, 860),
  );
  const [resizing, setResizing] = useState<'rail' | 'artifact' | null>(null);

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
          ? Math.min(440, Math.max(220, start + delta))
          : Math.min(860, Math.max(260, start - delta));
      if (side === 'rail') setRailWidth(next);
      else setArtifactWidth(next);
      try {
        desktopBridge.storage.setItem(
          side === 'rail' ? 'codex.prefs.railWidth' : 'codex.prefs.artifactWidth',
          String(Math.round(next)),
        );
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
