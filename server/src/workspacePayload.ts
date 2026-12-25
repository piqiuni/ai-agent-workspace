import {
  getHost,
  getPathMappingForWorkspace,
  type PathMappingRow,
  type WorkspaceRow,
} from "./db/hosts.js";
import type { WorkspaceVerificationContext } from "./contracts.js";

export function publicPathMapping(mapping: PathMappingRow): Record<string, unknown> {
  return {
    id: mapping.id,
    hostId: mapping.hostId,
    workspaceId: mapping.workspaceId,
    localRoot: mapping.localRoot,
    hostRoot: mapping.hostRoot,
    state: mapping.state,
    platform: mapping.platform,
    caseSensitivity: mapping.caseSensitivity,
    homePath: mapping.homePath,
    verifiedAt: mapping.verifiedAt,
    errorCode: mapping.errorCode,
    error: mapping.error,
  };
}

export function publicWorkspaceWithMapping(
  workspace: WorkspaceRow,
  verification: PathMappingRow | null,
  verificationContext: WorkspaceVerificationContext | null = null,
): Record<string, unknown> {
  const host = getHost(workspace.userId, workspace.hostId);
  return {
    id: workspace.id,
    projectId: workspace.projectId,
    hostId: workspace.hostId,
    hostName: host?.config.name ?? null,
    hostKind: host?.config.kind ?? null,
    cwd: workspace.cwd,
    branch: workspace.branch,
    kind: workspace.kind,
    parentWorkspaceId: workspace.parentWorkspaceId,
    pinned: Boolean(workspace.pinned),
    archived: Boolean(workspace.archived),
    archivedAt: workspace.archivedAt ?? null,
    verification: verification ? publicPathMapping(verification) : null,
    verificationContext,
  };
}

export function publicWorkspace(
  workspace: WorkspaceRow,
  verificationContext: WorkspaceVerificationContext | null = null,
): Record<string, unknown> {
  return publicWorkspaceWithMapping(
    workspace,
    getPathMappingForWorkspace(workspace.userId, workspace.id),
    verificationContext,
  );
}
