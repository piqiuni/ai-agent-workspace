import {
  deleteMediaRefsForWorkspace,
  getHost,
  getPathMappingForWorkspace,
  getWorkspace,
  savePathMapping,
  updateHost,
  type HostRow,
  type PathMappingRow,
  type WorkspaceRow,
} from "./db.js";
import { db, inImmediateTransaction } from "./db/core.js";
import type { HostPathReport } from "./hostPathReport.js";

/**
 * `path_mappings` has no revision column, so a verification that resolves late
 * must not overwrite state written while it was probing. Compare the Host,
 * Workspace identity and mapping read before the bounded probe against fresh
 * reads; any change means a newer edit or verification owns the current state.
 */
export function verificationWriteStillCurrent(
  userId: string,
  hostId: string,
  hostUpdatedAt: number,
  workspaceId: string,
  workspaceCwd: string,
  before: PathMappingRow | null,
): boolean {
  const currentHost = getHost(userId, hostId);
  if (!currentHost || currentHost.updatedAt !== hostUpdatedAt) return false;
  const currentWorkspace = getWorkspace(userId, workspaceId);
  if (
    !currentWorkspace ||
    currentWorkspace.hostId !== hostId ||
    currentWorkspace.cwd !== workspaceCwd
  ) {
    return false;
  }
  const current = getPathMappingForWorkspace(userId, workspaceId);
  if (!before) return current === null;
  return (
    current !== null &&
    current.id === before.id &&
    current.state === before.state &&
    current.hostRoot === before.hostRoot &&
    current.platform === before.platform &&
    current.caseSensitivity === before.caseSensitivity &&
    current.errorCode === before.errorCode &&
    current.updatedAt === before.updatedAt
  );
}

export type VerifiedPathCommit =
  | { conflict: true }
  | { conflict: false; workspace: WorkspaceRow; mapping: PathMappingRow };

/**
 * Persist one successful path report only if the Host, Workspace and mapping
 * read before the bounded probe are still current. The guard runs before
 * savePathMapping, updateHost and any media-ref deletion, so a report from an
 * old Host configuration or Workspace root cannot overwrite newer state.
 */
export function commitVerifiedPathReport(
  userId: string,
  host: HostRow,
  workspace: WorkspaceRow,
  report: HostPathReport,
  mappingBefore: PathMappingRow | null,
  hostUpdatedAt: number,
): VerifiedPathCommit {
  const commit = (): VerifiedPathCommit => {
    if (
      !verificationWriteStillCurrent(
        userId,
        host.id,
        hostUpdatedAt,
        workspace.id,
        workspace.cwd,
        mappingBefore,
      )
    ) {
      return { conflict: true };
    }
    const mapping = savePathMapping({
      userId,
      hostId: host.id,
      workspaceId: workspace.id,
      // Only the Gateway's own Host adapter can supply a Gateway-local root.
      // Remote Hosts keep this metadata null; `hostRoot` remains their authority.
      localRoot: host.config.kind === "local" ? report.hostRoot : null,
      hostRoot: report.hostRoot,
      state: "verified",
      platform: report.platform,
      caseSensitivity: report.caseSensitivity,
      homePath: report.homePath,
      verifiedAt: Date.now(),
      errorCode: null,
      error: null,
    });
    // Tokens minted under a different root must not resurface if the root is
    // later re-verified back to that path.
    if (mappingBefore && mappingBefore.hostRoot !== report.hostRoot) {
      deleteMediaRefsForWorkspace(userId, workspace.id);
    }
    // Rewriting an identical config would bump the Host revision, clear provider
    // capabilities and make a sibling Workspace verification from the same
    // snapshot look stale. Only persist adapter semantics that actually changed.
    const semanticsChanged =
      host.config.platform !== report.platform ||
      host.config.caseSensitivity !== report.caseSensitivity ||
      (host.config.homePath ?? null) !== (report.homePath ?? null);
    if (semanticsChanged) {
      const nextConfig = {
        ...host.config,
        platform: report.platform,
        caseSensitivity: report.caseSensitivity,
      };
      if (report.homePath) nextConfig.homePath = report.homePath;
      else delete nextConfig.homePath;
      if (!updateHost(userId, host.id, nextConfig)) {
        throw new Error("Host disappeared during verification commit");
      }
    }
    // Respond with the row current after the write instead of the stale snapshot.
    return {
      conflict: false,
      workspace: getWorkspace(userId, workspace.id) ?? workspace,
      mapping,
    };
  };
  return db.isTransaction ? commit() : inImmediateTransaction<VerifiedPathCommit>(commit);
}

export function recordFailedPathVerification(
  userId: string,
  host: HostRow,
  workspace: WorkspaceRow,
  mappingBefore: PathMappingRow | null,
  hostUpdatedAt: number,
  failure: {
    platform: PathMappingRow["platform"];
    caseSensitivity: PathMappingRow["caseSensitivity"];
    homePath: string | null;
    errorCode: PathMappingRow["errorCode"];
    error: string;
  },
): boolean {
  const record = (): boolean => {
    if (
      !verificationWriteStillCurrent(
        userId,
        host.id,
        hostUpdatedAt,
        workspace.id,
        workspace.cwd,
        mappingBefore,
      )
    ) {
      return false;
    }
    savePathMapping({
      userId,
      hostId: host.id,
      workspaceId: workspace.id,
      localRoot: null,
      hostRoot: null,
      state: "failed",
      platform: failure.platform,
      caseSensitivity: failure.caseSensitivity,
      homePath: failure.homePath,
      verifiedAt: null,
      errorCode: failure.errorCode,
      error: failure.error,
    });
    deleteMediaRefsForWorkspace(userId, workspace.id);
    return true;
  };
  return db.isTransaction ? record() : inImmediateTransaction(record);
}
