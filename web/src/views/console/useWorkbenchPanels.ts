import { useState, type PointerEvent as ReactPointerEvent } from 'react';
import { desktopBridge } from '../../lib/desktop';
import type { TerminalDraftHandoff } from '../../lib/terminalHandoff';
import type { MediaRef } from '../../lib/api';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import { loadWidth } from './sessionEvents';

export function useWorkbenchPanels() {
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [panelMode, setPanelMode] = useState<InspectorMode>('changes');
  const [preview, setPreview] = useState<MediaRef | null>(null);
  const [terminalHandoff, setTerminalHandoff] = useState<
    (TerminalDraftHandoff & { hostId: string; sessionId: string }) | null
  >(null);
  const [railWidth, setRailWidth] = useState(() =>
    loadWidth('codex.prefs.railWidth', 272, 220, 440),
  );
  const [artifactWidth, setArtifactWidth] = useState(() =>
    loadWidth('codex.prefs.artifactWidth', 312, 260, 620),
  );
  const [resizing, setResizing] = useState<'rail' | 'artifact' | null>(null);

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
          : Math.min(620, Math.max(260, start - delta));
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

  const showInspector = (mode: InspectorMode) => {
    setPanelMode(mode);
    setArtifactOpen(true);
  };

  const openMedia = (media: MediaRef) => {
    setPreview(media);
    setPanelMode('changes');
    setArtifactOpen(true);
  };

  return {
    artifactOpen,
    setArtifactOpen,
    panelMode,
    setPanelMode,
    preview,
    setPreview,
    terminalHandoff,
    setTerminalHandoff,
    railWidth,
    artifactWidth,
    resizing,
    startResize,
    showInspector,
    openMedia,
  };
}
