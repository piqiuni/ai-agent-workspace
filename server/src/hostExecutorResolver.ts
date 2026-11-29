import crypto from "node:crypto";
import type { HostExecutorResolver, HostExecutorResolution } from "./hostExecutor.js";
import type { HostExecutorRequestV1 } from "./delegationRuntime.js";
import {
  getDelegation,
  getHost,
  getWorkspace,
} from "./db.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifiedWorkspaceScope, WorkspaceScopeError } from "./hostPathScope.js";
import { normalizeHostAbsolutePath } from "./hostPath.js";

function sameHostPath(left: string, right: string, semantics: Parameters<typeof normalizeHostAbsolutePath>[1]): boolean {
  try {
    const normalizedLeft = normalizeHostAbsolutePath(left, semantics);
    const normalizedRight = normalizeHostAbsolutePath(right, semantics);
    return semantics.caseSensitivity === "insensitive"
      ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
      : normalizedLeft === normalizedRight;
  } catch {
    return false;
  }
}

/**
 * Stable identity for a verified Workspace mapping. This is intentionally
 * derived from server-owned identifiers and path semantics, never from a
 * caller-provided absolute path.
 */
export function workspaceRootDigest(scope: {
  workspaceId: string;
  hostId: string;
  root: string;
  mapping: {
    id: string;
    state: string;
    platform: string;
    caseSensitivity: string;
    verifiedAt: number | null;
  };
}): string {
  const identity = JSON.stringify({
    version: "workspace-root-v1",
    hostId: scope.hostId,
    workspaceId: scope.workspaceId,
    mappingId: scope.mapping.id,
    state: scope.mapping.state,
    platform: scope.mapping.platform,
    caseSensitivity: scope.mapping.caseSensitivity,
    verifiedAt: scope.mapping.verifiedAt,
    root: scope.root,
  });
  return crypto.createHash("sha256").update(identity, "utf8").digest("hex");
}

function equalStringArrays(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/**
 * Resolve all execution authority from the authenticated user's SQLite rows.
 * The request is only an identity claim that is checked against the current
 * delegation, Host, Workspace and verified mapping.
 */
export function dbHostExecutorResolver(userId: string): HostExecutorResolver {
  return {
    async resolve(request: HostExecutorRequestV1): Promise<HostExecutorResolution | null> {
      const delegation = getDelegation(userId, request.delegationId);
      if (!delegation || delegation.status !== "planned" || delegation.expiresAt <= Date.now()) {
        return null;
      }
      if (
        delegation.targetProviderId !== request.providerId
        || delegation.targetHostId !== request.hostId
        || delegation.targetWorkspaceId !== request.workspace.id
        || delegation.permission !== request.policy.permission
        || delegation.expiresAt !== request.policy.deadline
        || !equalStringArrays(delegation.acceptanceProfileIds, request.policy.acceptanceProfileIds)
      ) {
        return null;
      }
      const host = getHost(userId, request.hostId);
      if (!host || isHostDisabled(host.config)) return null;
      const workspace = getWorkspace(userId, request.workspace.id);
      if (!workspace || workspace.hostId !== host.id || !workspace.branch) return null;
      let scope;
      try {
        scope = verifiedWorkspaceScope(userId, host, workspace.id);
      } catch (error) {
        if (error instanceof WorkspaceScopeError) return null;
        throw error;
      }
      if (!sameHostPath(scope.root, delegation.targetWorkspaceRoot, scope.semantics)) return null;
      if (request.worktree.branch !== workspace.branch || request.worktree.directoryId !== workspace.id) {
        return null;
      }
      const digest = workspaceRootDigest(scope);
      if (request.workspace.rootDigest !== digest) return null;
      return {
        userId,
        hostId: host.id,
        workspaceId: workspace.id,
        workspaceRootDigest: digest,
        worktreeBranch: workspace.branch,
        worktreeDirectoryId: workspace.id,
      };
    },
  };
}
