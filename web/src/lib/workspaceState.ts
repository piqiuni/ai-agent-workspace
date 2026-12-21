import { api, type PathMapping, type Workspace } from './api';

export const WORKSPACE_STATE_EVENT = 'sovrel:workspace-state-changed';

export type WorkspaceStateChangeSource =
  | 'verify'
  | 'verify_failed'
  | 'refresh'
  | 'mutation';

export interface WorkspaceStateChangeDetail {
  source: WorkspaceStateChangeSource;
  workspaceId: string | null;
  workspace?: Workspace | null;
  workspaces?: Workspace[];
  at: number;
}

export interface WorkspaceVerificationResult {
  workspace: Workspace;
  verification: PathMapping;
  workspaces?: Workspace[];
  refreshError?: unknown;
}

export function publishWorkspaceState(
  detail: Omit<WorkspaceStateChangeDetail, 'at'>,
): void {
  if (
    typeof window === 'undefined' ||
    typeof CustomEvent !== 'function'
  ) {
    return;
  }
  const snapshot: WorkspaceStateChangeDetail = { ...detail, at: Date.now() };
  window.dispatchEvent(
    new CustomEvent<WorkspaceStateChangeDetail>(WORKSPACE_STATE_EVENT, {
      detail: snapshot,
    }),
  );
}

export function subscribeWorkspaceState(
  listener: (detail: WorkspaceStateChangeDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handle = (event: Event) => {
    const detail = (event as CustomEvent<WorkspaceStateChangeDetail | undefined>).detail;
    if (detail && typeof detail.source === 'string') listener(detail);
  };
  window.addEventListener(WORKSPACE_STATE_EVENT, handle);
  return () => window.removeEventListener(WORKSPACE_STATE_EVENT, handle);
}

export function mergeWorkspaceState(
  current: readonly Workspace[],
  detail: WorkspaceStateChangeDetail,
): Workspace[] {
  if (detail.workspaces) return detail.workspaces;
  const updated = detail.workspace;
  if (!updated) return [...current];
  return current.some((entry) => entry.id === updated.id)
    ? current.map((entry) => (entry.id === updated.id ? updated : entry))
    : [...current, updated];
}

export async function refreshWorkspaceState(
  workspaceId: string | null = null,
): Promise<Workspace[]> {
  const result = await api.workspaces();
  publishWorkspaceState({
    source: 'refresh',
    workspaceId,
    workspaces: result.workspaces,
  });
  return result.workspaces;
}

/**
 * Verify through the Host, then re-read the server's Workspace list even on
 * failure because failed mappings are persisted server-side. The published
 * snapshot is the single source consumed by rail, settings, dialogs and
 * delegation selectors.
 */
export async function verifyWorkspaceAndRefresh(
  workspaceId: string,
): Promise<WorkspaceVerificationResult> {
  let verified: { workspace: Workspace; verification: PathMapping };
  try {
    verified = await api.verifyWorkspace(workspaceId);
  } catch (error) {
    try {
      const refreshed = await api.workspaces();
      publishWorkspaceState({
        source: 'verify_failed',
        workspaceId,
        workspace: refreshed.workspaces.find((entry) => entry.id === workspaceId) ?? null,
        workspaces: refreshed.workspaces,
      });
    } catch {
      // Preserve the authoritative verification failure for the caller.
    }
    throw error;
  }

  try {
    const refreshed = await api.workspaces();
    publishWorkspaceState({
      source: 'verify',
      workspaceId,
      workspace:
        refreshed.workspaces.find((entry) => entry.id === workspaceId) ??
        verified.workspace,
      workspaces: refreshed.workspaces,
    });
    return { ...verified, workspaces: refreshed.workspaces };
  } catch (refreshError) {
    publishWorkspaceState({
      source: 'verify',
      workspaceId,
      workspace: verified.workspace,
    });
    return { ...verified, refreshError };
  }
}
