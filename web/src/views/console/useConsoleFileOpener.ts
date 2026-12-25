import { api, type MediaRef, type SessionSummary, type Workspace } from '../../lib/api';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import { basename } from '../../lib/format';
import { useT } from '../../i18n/store';
import { isSandboxSchemeUrl, resolveSandboxFileLink } from '../../lib/sandboxLinks';
import { messageOf } from './sessionEvents';

export function workspaceIdForSession(
  hostId: string | null,
  cwd: string | null,
  workspaces: Workspace[],
): string | null {
  if (!hostId || !cwd) return null;
  const normalize = (value: string) =>
    value.replace(/\\/g, '/').replace(/\/+$/, '');
  const target = normalize(cwd);
  const candidates = workspaces.filter((workspace) => workspace.hostId === hostId);
  const exact = candidates
    .filter((workspace) => {
      const root = normalize(workspace.cwd);
      return target === root || target.startsWith(`${root}/`);
    })
    .sort((left, right) => right.cwd.length - left.cwd.length)[0];
  if (exact) return exact.id;
  const lowerTarget = target.toLowerCase();
  return (
    candidates
      .filter((workspace) => {
        const root = normalize(workspace.cwd).toLowerCase();
        return lowerTarget === root || lowerTarget.startsWith(`${root}/`);
      })
      .sort((left, right) => right.cwd.length - left.cwd.length)[0]?.id ?? null
  );
}

export function normalizeLocalFileInput(rawPath: string, workspaceRoot?: string | null): string {
  const trimmed = rawPath.trim();
  if (isSandboxSchemeUrl(trimmed)) {
    return resolveSandboxFileLink(trimmed, workspaceRoot)?.path ?? '';
  }
  let cleaned = trimmed.replace(/^file:\/\//i, '');
  if (/^\/+[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
  }
  try {
    if (/%[0-9A-Fa-f]{2}/.test(cleaned)) {
      cleaned = decodeURIComponent(cleaned);
    }
  } catch {
    /* keep raw string */
  }
  return cleaned
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:(\d+)(?::\d+)?(?:-\d+)?$/, '')
    .trim();
}

export function useConsoleFileOpener({
  selectedHostId,
  session,
  activeCwd = null,
  workspaces,
  openMediaTab,
  setPreview,
  setPanelMode,
  setArtifactOpen,
  setError,
  setFileOpenError,
}: {
  selectedHostId: string | null;
  session: SessionSummary | null;
  activeCwd?: string | null;
  workspaces: Workspace[];
  openMediaTab?: (preview: MediaRef) => void;
  setPreview: (preview: MediaRef | null) => void;
  setPanelMode: (mode: InspectorMode) => void;
  setArtifactOpen: (open: boolean) => void;
  setError: (message: string) => void;
  setFileOpenError?: (message: string) => void;
}) {
  const { t } = useT();

  return (rawPath: string) => {
    if (!selectedHostId) return;
    const effectiveCwd = session?.cwd ?? activeCwd ?? null;
    const path = normalizeLocalFileInput(rawPath, effectiveCwd);
    if (!path) {
      if (isSandboxSchemeUrl(rawPath)) {
        const message = t('console.error.openFile');
        setFileOpenError?.(message);
        setError(message);
      }
      return;
    }
    const workspaceId =
      workspaceIdForSession(selectedHostId, effectiveCwd, workspaces) ??
      session?.workspaceId ??
      null;
    setFileOpenError?.('');
    setPanelMode('changes');
    setArtifactOpen(true);
    // Transcript paths are explicit user input, not batch-minted references.
    void api
      .mountMedia(selectedHostId, path, effectiveCwd, workspaceId)
      .then((media) => {
        const enriched: MediaRef = {
          ...media,
          path: media.path || path,
          name: media.name || basename(path),
        };
        setError('');
        setFileOpenError?.('');
        (openMediaTab ?? setPreview)(enriched);
      })
      .catch((cause: unknown) => {
        const message = messageOf(cause, t('console.error.openFile'));
        setFileOpenError?.(message);
        setError(message);
      });
  };
}
