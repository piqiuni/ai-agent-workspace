import {
  deleteMediaRefsForWorkspace,
  findWorkspaceByCanonicalPath,
  getHost,
  getPathMappingForWorkspace,
  getWorkspace,
  listHosts,
  listWorkspaces,
  savePathMapping,
  updateHost,
  type HostRow,
  type PathMappingRow,
  type WorkspaceRow,
} from "./db.js";
import { db, inImmediateTransaction } from "./db/core.js";
import type { HostPathReport } from "./hostPathReport.js";
import type { WorkspaceVerificationContext } from "./contracts.js";
import { diagnosticWorkspacePathIdentityKey } from "./workspacePathIdentity.js";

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
    savePathMapping({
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
    // Reconciliation can move this verification to a canonical survivor. Re-read
    // both the Workspace and its mapping so callers never receive a deleted ID or
    // a mapping row that is still attached to the removed duplicate.
    const currentHost = getHost(userId, host.id) ?? host;
    const survivingWorkspace =
      getWorkspace(userId, workspace.id) ??
      findWorkspaceByCanonicalPath(userId, currentHost, report.hostRoot);
    if (!survivingWorkspace) {
      throw new Error("verified Workspace disappeared during canonical reconciliation");
    }
    const survivingMapping = getPathMappingForWorkspace(userId, survivingWorkspace.id);
    if (!survivingMapping || survivingMapping.state !== "verified") {
      throw new Error("verified Workspace mapping disappeared during canonical reconciliation");
    }
    return {
      conflict: false,
      workspace: survivingWorkspace,
      mapping: survivingMapping,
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

function contextPathKey(
  hostById: ReadonlyMap<string, HostRow>,
  workspace: WorkspaceRow,
  mapping: PathMappingRow | null | undefined,
): string {
  return diagnosticWorkspacePathIdentityKey(
    "",
    mapping?.state === "verified" && mapping.hostRoot
      ? mapping.hostRoot
      : workspace.cwd,
    hostById.get(workspace.hostId)?.config,
  );
}

/**
 * Build the additive verification context for every Workspace in one pass.
 * This never upgrades or downgrades a persisted mapping; it only explains it
 * against the current Host binding and same-root Workspaces on other Hosts.
 */
export function buildWorkspaceVerificationContexts(
  userId: string,
  workspaces: readonly WorkspaceRow[] = listWorkspaces(userId),
): Map<string, WorkspaceVerificationContext> {
  const hostById = new Map(listHosts(userId).map((host) => [host.id, host] as const));
  const mappingByWorkspace = new Map(
    workspaces.map(
      (workspace) =>
        [workspace.id, getPathMappingForWorkspace(userId, workspace.id)] as const,
    ),
  );
  const sameHostCounts = new Map<string, number>();
  const sameRootVerified = new Map<
    string,
    Array<{ hostId: string; hostName: string }>
  >();

  for (const workspace of workspaces) {
    const mapping = mappingByWorkspace.get(workspace.id);
    const pathKey = contextPathKey(hostById, workspace, mapping);
    const hostKey = `${workspace.hostId}\0${pathKey}`;
    sameHostCounts.set(hostKey, (sameHostCounts.get(hostKey) ?? 0) + 1);
    if (mapping?.state === "verified" && mapping.hostId === workspace.hostId) {
      const host = hostById.get(workspace.hostId);
      const entries = sameRootVerified.get(pathKey) ?? [];
      entries.push({ hostId: workspace.hostId, hostName: host?.config.name ?? workspace.hostId });
      sameRootVerified.set(pathKey, entries);
    }
  }

  const contexts = new Map<string, WorkspaceVerificationContext>();
  for (const workspace of workspaces) {
    const host = hostById.get(workspace.hostId);
    const mapping = mappingByWorkspace.get(workspace.id);
    const base = {
      reasonCode: null as string | null,
      verifiedHostId: null as string | null,
      verifiedHostName: null as string | null,
      conflictingWorkspaceId: null as string | null,
    };
    if (!host) {
      contexts.set(workspace.id, { ...base, state: "missing_host", reasonCode: "missing_host" });
      continue;
    }
    if (host.config.enabled === false) {
      contexts.set(workspace.id, { ...base, state: "disabled", reasonCode: "host_disabled" });
      continue;
    }
    if (host.config.kind === "ws" || host.config.kind === "agent") {
      contexts.set(workspace.id, {
        ...base,
        state: "unsupported",
        reasonCode: "host_kind_unsupported",
      });
      continue;
    }
    if (mapping && mapping.hostId !== workspace.hostId) {
      contexts.set(workspace.id, {
        ...base,
        state: "mapping_conflict",
        reasonCode: "mapping_host_mismatch",
      });
      continue;
    }
    if (mapping?.state === "verified") {
      if (!mapping.hostRoot) {
        contexts.set(workspace.id, {
          ...base,
          state: "mapping_conflict",
          reasonCode: "verified_root_missing",
        });
      } else {
        contexts.set(workspace.id, { ...base, state: "verified" });
      }
      continue;
    }
    if (mapping?.state === "failed") {
      if (mapping.errorCode === "path_unverified" || mapping.errorCode === "invalid_path") {
        contexts.set(workspace.id, {
          ...base,
          state: "missing_path",
          reasonCode: mapping.errorCode,
        });
      } else if (
        mapping.errorCode === "host_offline" ||
        mapping.errorCode === "host_auth_required"
      ) {
        contexts.set(workspace.id, {
          ...base,
          state: "host_offline",
          reasonCode: mapping.errorCode,
        });
      } else {
        contexts.set(workspace.id, {
          ...base,
          state: "failed",
          reasonCode: mapping.errorCode,
        });
      }
      continue;
    }

    const pathKey = contextPathKey(hostById, workspace, mapping);
    const verifiedElsewhere = (sameRootVerified.get(pathKey) ?? []).find(
      (entry) => entry.hostId !== workspace.hostId,
    );
    if (verifiedElsewhere) {
      contexts.set(workspace.id, {
        ...base,
        state: "verified_on_other_host",
        reasonCode: "verified_on_other_host",
        verifiedHostId: verifiedElsewhere.hostId,
        verifiedHostName: verifiedElsewhere.hostName,
      });
      continue;
    }
    if ((sameHostCounts.get(`${workspace.hostId}\0${pathKey}`) ?? 0) > 1) {
      contexts.set(workspace.id, {
        ...base,
        state: "mapping_conflict",
        reasonCode: "duplicate_same_host_root",
      });
      continue;
    }
    contexts.set(workspace.id, {
      ...base,
      state: "unverified",
      reasonCode: mapping?.errorCode ?? "path_unverified",
    });
  }
  return contexts;
}
