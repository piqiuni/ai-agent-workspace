import type { HostPathSemantics } from "./contracts.js";
import { getHost, getWorkspace, type HostConfig } from "./db.js";
import { HostDisabledError, isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "./hostPathScope.js";
import { ensureVerifiedWorkspaceScope } from "./workspaceAutoVerify.js";

export interface MemoryTarget {
  workspace: {
    id: string;
    projectId: string | null;
    hostId: string;
    cwd: string;
    branch: string | null;
  };
  host: { id: string; config: HostConfig };
  scope: {
    workspaceId: string;
    hostId: string;
    root: string;
    semantics: HostPathSemantics;
  };
}

function buildTarget(
  workspace: NonNullable<ReturnType<typeof getWorkspace>>,
  host: NonNullable<ReturnType<typeof getHost>>,
  scope: ReturnType<typeof verifiedWorkspaceScope>,
): MemoryTarget {
  return {
    workspace: {
      id: workspace.id,
      projectId: workspace.projectId,
      hostId: workspace.hostId,
      cwd: workspace.cwd,
      branch: workspace.branch,
    },
    host: { id: host.id, config: host.config },
    scope: {
      workspaceId: scope.workspaceId,
      hostId: scope.hostId,
      root: scope.root,
      semantics: scope.semantics,
    },
  };
}

function lookupEnabledHostAndWorkspace(userId: string, workspaceId: string) {
  const workspace = getWorkspace(userId, workspaceId);
  if (!workspace) {
    throw new WorkspaceScopeError("not_found", "workspace not found");
  }
  const host = getHost(userId, workspace.hostId);
  if (!host) {
    throw new WorkspaceScopeError("not_found", "workspace host not found");
  }
  if (isHostDisabled(host.config)) {
    throw new HostDisabledError();
  }
  return { workspace, host };
}

/** Synchronous revalidation check immediately before an atomic write. */
export function memoryTarget(userId: string, workspaceId: string): MemoryTarget {
  const { workspace, host } = lookupEnabledHostAndWorkspace(userId, workspaceId);
  const scope = verifiedWorkspaceScope(userId, host, workspace.id);
  return buildTarget(workspace, host, scope);
}

/**
 * Route-entry memory target lookup with transparent on-demand verification for
 * unverified Workspaces on online local/SSH Hosts.
 */
export async function resolveMemoryTarget(
  userId: string,
  workspaceId: string,
): Promise<MemoryTarget> {
  const { workspace, host } = lookupEnabledHostAndWorkspace(userId, workspaceId);
  const scope = await ensureVerifiedWorkspaceScope(userId, host, workspace.id);
  return buildTarget(workspace, host, scope);
}
