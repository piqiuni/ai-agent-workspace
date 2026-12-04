import { api, type MediaRef, type SessionSummary, type Workspace } from '../../lib/api';
import type { InspectorMode } from '../../components/WorkspaceHeader';
import { useT } from '../../i18n/store';
import { messageOf } from './sessionEvents';

function workspaceIdForSession(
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

export function useConsoleFileOpener({
  selectedHostId,
  session,
  workspaces,
  setPreview,
  setPanelMode,
  setArtifactOpen,
  setError,
}: {
  selectedHostId: string | null;
  session: SessionSummary | null;
  workspaces: Workspace[];
  setPreview: (preview: MediaRef | null) => void;
  setPanelMode: (mode: InspectorMode) => void;
  setArtifactOpen: (open: boolean) => void;
  setError: (message: string) => void;
}) {
  const { t } = useT();

  return (rawPath: string) => {
    if (!selectedHostId) return;
    const path = rawPath.replace(/^sandbox:/i, '').replace(/^file:\/\//i, '');
    if (!path) return;
    const workspaceId = workspaceIdForSession(
      selectedHostId,
      session?.cwd ?? null,
      workspaces,
    );
    if (!workspaceId) {
      setPreview(null);
      setError(t('console.error.openFileOutside'));
      return;
    }
    setPanelMode('changes');
    setArtifactOpen(true);
    // Transcript paths are explicit user input, not batch-minted references.
    void api
      .mountMedia(selectedHostId, path, session?.cwd ?? null, workspaceId)
      .then((media) => setPreview(media))
      .catch((cause: unknown) => {
        setPreview(null);
        setError(messageOf(cause, t('console.error.openFile')));
      });
  };
}
