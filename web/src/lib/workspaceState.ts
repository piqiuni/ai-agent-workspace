import { api, type Host, type PathMapping, type Workspace } from './api';
import { isHostOnlineForWorkspaceVerify } from './workspaceVerification';

export const WORKSPACE_STATE_EVENT = 'sovrel:workspace-state-changed';

export type WorkspaceStateChangeSource =
  | 'verify'
  | 'verify_failed'
  | 'refresh'
  | 'mutation'
  | 'auth_reset';

export interface WorkspaceStateChangeDetail {
  source: WorkspaceStateChangeSource;
  workspaceId: string | null;
  workspace?: Workspace | null;
  workspaces?: Workspace[];
  generation: number;
  at: number;
}

export interface WorkspaceVerificationResult {
  workspace: Workspace;
  verification: PathMapping;
  workspaces?: Workspace[];
  refreshError?: unknown;
  generation: number;
  authEpoch: number;
  published: boolean;
}

export interface WorkspaceStateRefreshResult {
  workspaces: Workspace[];
  generation: number;
  authEpoch: number;
  published: boolean;
}

export interface WorkspaceSnapshotReadResult {
  workspaces: Workspace[];
  generation: number;
  authCurrent: boolean;
  current: boolean;
}

let issuedWorkspaceStateGeneration = 0;
let publishedWorkspaceStateGeneration = 0;
let activeWorkspaceStateAuthEpoch = 0;
let activeWorkspaceStateUserId: string | null = null;
const inFlightVerifications = new Map<string, Promise<WorkspaceVerificationResult>>();
const verifyingWorkspaceIds = new Set<string>();
const verifyingListeners = new Set<(ids: ReadonlySet<string>) => void>();

function notifyVerifyingListeners(): void {
  const snapshot = new Set(verifyingWorkspaceIds);
  for (const listener of verifyingListeners) {
    listener(snapshot);
  }
}

export function isWorkspaceVerifying(workspaceId: string): boolean {
  return verifyingWorkspaceIds.has(workspaceId);
}

export function subscribeVerifyingWorkspaces(
  listener: (ids: ReadonlySet<string>) => void,
): () => void {
  verifyingListeners.add(listener);
  return () => {
    verifyingListeners.delete(listener);
  };
}

function nextWorkspaceStateGeneration(): number {
  issuedWorkspaceStateGeneration += 1;
  return issuedWorkspaceStateGeneration;
}

function currentWorkspaceStateOperation(): {
  generation: number;
  authEpoch: number;
  userId: string | null;
} {
  return {
    generation: nextWorkspaceStateGeneration(),
    authEpoch: activeWorkspaceStateAuthEpoch,
    userId: activeWorkspaceStateUserId,
  };
}

function isCurrentWorkspaceStateOperation(operation: {
  generation: number;
  authEpoch: number;
  userId: string | null;
}): boolean {
  return (
    operation.authEpoch === activeWorkspaceStateAuthEpoch &&
    operation.userId === activeWorkspaceStateUserId
  );
}

/**
 * Bind all subsequently issued Workspace state operations to the authenticated
 * user. Any login/logout/user transition increments the epoch and clears the
 * previously published snapshot before a replacement view can mount.
 */
export function setWorkspaceStateAuthUser(userId: string | null): void {
  const normalized = String(userId ?? '').trim() || null;
  if (normalized === activeWorkspaceStateUserId) return;
  activeWorkspaceStateUserId = normalized;
  activeWorkspaceStateAuthEpoch += 1;
  issuedWorkspaceStateGeneration = 0;
  publishedWorkspaceStateGeneration = 0;
  inFlightVerifications.clear();
  verifyingWorkspaceIds.clear();
  notifyVerifyingListeners();
  publishWorkspaceState({
    source: 'auth_reset',
    workspaceId: null,
    workspaces: [],
  });
}

export function publishWorkspaceState(
  detail: Omit<WorkspaceStateChangeDetail, 'at' | 'generation'> & {
    generation?: number;
  },
  operation = currentWorkspaceStateOperation(),
): boolean {
  if (!isCurrentWorkspaceStateOperation(operation)) return false;
  if (operation.generation < publishedWorkspaceStateGeneration) return false;
  publishedWorkspaceStateGeneration = operation.generation;
  issuedWorkspaceStateGeneration = Math.max(
    issuedWorkspaceStateGeneration,
    operation.generation,
  );
  if (
    typeof window === 'undefined' ||
    typeof CustomEvent !== 'function'
  ) {
    return true;
  }
  const snapshot: WorkspaceStateChangeDetail = {
    ...detail,
    generation: operation.generation,
    at: Date.now(),
  };
  window.dispatchEvent(
    new CustomEvent<WorkspaceStateChangeDetail>(WORKSPACE_STATE_EVENT, {
      detail: snapshot,
    }),
  );
  return true;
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
): Promise<WorkspaceStateRefreshResult> {
  const operation = currentWorkspaceStateOperation();
  const result = await api.workspaces();
  const published = publishWorkspaceState(
    {
      source: 'refresh',
      workspaceId,
      workspaces: result.workspaces,
    },
    operation,
  );
  return {
    workspaces: result.workspaces,
    generation: operation.generation,
    authEpoch: operation.authEpoch,
    published,
  };
}

/**
 * Passive reads stay in the caller instead of publishing a global replacement.
 * The captured auth epoch still prevents a delayed response from crossing a
 * logout/login boundary.
 */
export async function loadWorkspaceSnapshot(): Promise<WorkspaceSnapshotReadResult> {
  const operation = currentWorkspaceStateOperation();
  const result = await api.workspaces();
  const authCurrent = isCurrentWorkspaceStateOperation(operation);
  const current =
    authCurrent &&
    operation.generation >= publishedWorkspaceStateGeneration;
  return {
    workspaces: current ? result.workspaces : [],
    generation: operation.generation,
    authCurrent,
    current,
  };
}

/**
 * Verify through the Host, then re-read the server's Workspace list even on
 * failure because failed mappings are persisted server-side. Deduplicated
 * single-flight per `(authEpoch, workspaceId)` so rapid clicks, renders, or
 * background auto-verifications never spam concurrent probes.
 */
export function verifyWorkspaceAndRefresh(
  workspaceId: string,
): Promise<WorkspaceVerificationResult> {
  const flightKey = `${activeWorkspaceStateAuthEpoch}:${workspaceId}`;
  const existing = inFlightVerifications.get(flightKey);
  if (existing) return existing;

  const operation = currentWorkspaceStateOperation();
  verifyingWorkspaceIds.add(workspaceId);
  notifyVerifyingListeners();

  const task = (async (): Promise<WorkspaceVerificationResult> => {
    let verified: { workspace: Workspace; verification: PathMapping };
    try {
      verified = await api.verifyWorkspace(workspaceId);
    } catch (error) {
      try {
        const refreshed = await api.workspaces();
        publishWorkspaceState(
          {
            source: 'verify_failed',
            workspaceId,
            workspace: refreshed.workspaces.find((entry) => entry.id === workspaceId) ?? null,
            workspaces: refreshed.workspaces,
          },
          operation,
        );
      } catch {
        // Preserve the authoritative verification failure for the caller.
      }
      throw error;
    }

    try {
      const refreshed = await api.workspaces();
      const published = publishWorkspaceState(
        {
          source: 'verify',
          workspaceId,
          workspace:
            refreshed.workspaces.find((entry) => entry.id === workspaceId) ??
            verified.workspace,
          workspaces: refreshed.workspaces,
        },
        operation,
      );
      return {
        ...verified,
        workspaces: refreshed.workspaces,
        generation: operation.generation,
        authEpoch: operation.authEpoch,
        published,
      };
    } catch (refreshError) {
      const published = publishWorkspaceState(
        {
          source: 'verify',
          workspaceId,
          workspace: verified.workspace,
        },
        operation,
      );
      return {
        ...verified,
        refreshError,
        generation: operation.generation,
        authEpoch: operation.authEpoch,
        published,
      };
    }
  })().finally(() => {
    if (inFlightVerifications.get(flightKey) === task) {
      inFlightVerifications.delete(flightKey);
    }
    if (operation.authEpoch === activeWorkspaceStateAuthEpoch) {
      verifyingWorkspaceIds.delete(workspaceId);
      notifyVerifyingListeners();
    }
  });

  inFlightVerifications.set(flightKey, task);
  return task;
}

export function canAutoVerifyWorkspace(
  host: Host | undefined,
  workspace: Workspace | null | undefined,
): boolean {
  if (!workspace || !isHostOnlineForWorkspaceVerify(host)) return false;
  if (workspace.verification?.state === 'verified') return false;
  const ctxState = workspace.verificationContext?.state;
  if (
    ctxState &&
    ctxState !== 'unverified' &&
    ctxState !== 'host_offline'
  ) {
    return false;
  }
  if (
    workspace.verification?.state === 'failed' &&
    workspace.verification.errorCode !== 'host_offline' &&
    workspace.verification.errorCode !== 'host_auth_required'
  ) {
    return false;
  }
  return true;
}

/**
 * Trigger a single-flight background verification for an `unverified` Workspace
 * when its Host is online. Safe to fire-and-forget on add/import/select.
 */
export async function triggerBackgroundWorkspaceVerify(
  workspace: Workspace | null | undefined,
  host: Host | undefined,
): Promise<WorkspaceVerificationResult | null> {
  if (!workspace || !canAutoVerifyWorkspace(host, workspace)) return null;
  try {
    return await verifyWorkspaceAndRefresh(workspace.id);
  } catch {
    return null;
  }
}

export async function triggerBackgroundWorkspaceVerifies(
  workspaces: readonly Workspace[],
  hosts: readonly Host[],
): Promise<void> {
  const hostById = new Map(hosts.map((entry) => [entry.id, entry] as const));
  const eligible = workspaces.filter((entry) =>
    canAutoVerifyWorkspace(hostById.get(entry.hostId), entry),
  );
  if (eligible.length === 0) return;
  await Promise.allSettled(
    eligible.map((entry) =>
      triggerBackgroundWorkspaceVerify(entry, hostById.get(entry.hostId)),
    ),
  );
}
