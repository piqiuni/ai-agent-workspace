import { ApiError, type Workspace, type WorkspaceDeleteImpact } from './api';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isReferenceCount(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.table === 'string' &&
    typeof value.column === 'string' &&
    typeof value.count === 'number' &&
    Number.isInteger(value.count) &&
    value.count >= 0
  );
}

function isWorkspaceTarget(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.hostId === 'string' &&
    typeof value.cwd === 'string' &&
    isRecord(value.verification) &&
    value.verification.state === 'verified'
  );
}

export function workspaceDeleteImpactFromPayload(
  payload: unknown,
): WorkspaceDeleteImpact | null {
  if (!isRecord(payload) || !isRecord(payload.impact)) return null;
  const impact = payload.impact;
  if (
    impact.revision !== 'workspace-reference-snapshot-v1' ||
    typeof impact.workspaceId !== 'string' ||
    typeof impact.fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(impact.fingerprint) ||
    typeof impact.totalReferences !== 'number' ||
    !Number.isInteger(impact.totalReferences) ||
    impact.totalReferences < 0 ||
    !Array.isArray(impact.references) ||
    !impact.references.every(isReferenceCount) ||
    !Array.isArray(impact.childWorkspaceIds) ||
    !impact.childWorkspaceIds.every((id) => typeof id === 'string') ||
    typeof impact.requiresResolution !== 'boolean' ||
    impact.allowedResolution !== 'explicit_reparent' ||
    !Array.isArray(impact.reparentTargets) ||
    !impact.reparentTargets.every(isWorkspaceTarget)
  ) {
    return null;
  }
  return impact as unknown as WorkspaceDeleteImpact;
}

export function workspaceDeleteErrorCode(error: unknown): string | null {
  return error instanceof ApiError && typeof error.code === 'string'
    ? error.code
    : null;
}

export function workspaceDeleteImpactFromError(
  error: unknown,
): WorkspaceDeleteImpact | null {
  return error instanceof ApiError
    ? workspaceDeleteImpactFromPayload(error.payload)
    : null;
}

export function eligibleWorkspaceReparentTargets(
  source: Workspace,
  targets: readonly Workspace[],
): Workspace[] {
  return targets.filter(
    (target) =>
      target.id !== source.id &&
      target.hostId === source.hostId &&
      target.verification?.state === 'verified',
  );
}
