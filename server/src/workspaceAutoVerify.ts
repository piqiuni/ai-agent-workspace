import type { HostPathErrorCode, HostPathSemantics } from "./contracts.js";
import {
  getHost,
  getPathMappingForWorkspace,
  getWorkspace,
  listWorkspaces,
  type HostRow,
  type PathMappingRow,
  type WorkspaceRow,
} from "./db.js";
import { disabledHostPayload, isHostDisabled } from "./hostDisabled.js";
import {
  HostPathError,
  hostPathSemanticsFrom,
  isHostPathWithinScope,
  normalizeHostAbsolutePath,
} from "./hostPath.js";
import {
  HostPathReportError,
  reportHostPath,
  type HostPathReportRuntime,
} from "./hostPathReport.js";
import {
  verifiedWorkspaceScope,
  verifiedWorkspaceScopeForCwd,
  WorkspaceScopeError,
  type ScopeErrorCode,
  type VerifiedWorkspaceScope,
} from "./hostPathScope.js";
import { enabledHostProviders } from "./hostProviderEnablement.js";
import { projectHostConnectivity } from "./hostReachability.js";
import { observedConnectionFor } from "./hub.js";
import { latestProviderProbe } from "./provider-probe.js";
import { peekHostTelemetry } from "./telemetry.js";
import {
  commitVerifiedPathReport,
  recordFailedPathVerification,
} from "./workspaceVerification.js";

const RECENT_REACHABLE_TTL_MS = 5 * 60_000;
const MAX_RECENT_REACHABLE_ENTRIES = 512;

export type WorkspaceVerifyErrorCode =
  | HostPathErrorCode
  | "not_found"
  | "conflict"
  | "host_disabled";

export class WorkspaceVerifyError extends Error {
  readonly status: number;
  readonly code: WorkspaceVerifyErrorCode;
  readonly payload?: Record<string, unknown>;

  constructor(
    status: number,
    code: WorkspaceVerifyErrorCode,
    message: string,
    payload?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkspaceVerifyError";
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export interface VerifyWorkspaceSuccess {
  workspace: WorkspaceRow;
  mapping: PathMappingRow;
}

const inFlightVerifications = new Map<string, Promise<VerifyWorkspaceSuccess>>();
const recentReachableHosts = new Map<string, number>();

function flightKey(userId: string, workspaceId: string): string {
  return `${userId}\0${workspaceId}`;
}

function hostKey(userId: string, hostId: string): string {
  return `${userId}\0${hostId}`;
}

/**
 * Record that a direct bounded SSH operation (such as folder browsing) just
 * reached this Host, so immediate workspace registration knows it is online.
 */
export function noteHostReachable(
  userId: string,
  hostId: string,
  now = Date.now(),
): void {
  const key = hostKey(userId, hostId);
  if (recentReachableHosts.has(key)) {
    recentReachableHosts.delete(key);
  } else if (recentReachableHosts.size >= MAX_RECENT_REACHABLE_ENTRIES) {
    const oldest = recentReachableHosts.keys().next().value;
    if (oldest !== undefined) recentReachableHosts.delete(oldest);
  }
  recentReachableHosts.set(key, now);
}

export function isRecentHostReachable(
  userId: string,
  hostId: string,
  now = Date.now(),
): boolean {
  const notedAt = recentReachableHosts.get(hostKey(userId, hostId));
  return notedAt !== undefined && now - notedAt <= RECENT_REACHABLE_TTL_MS;
}

export function clearHostReachableForTest(): void {
  recentReachableHosts.clear();
}

export function isWorkspaceVerificationInFlight(
  userId: string,
  workspaceId: string,
): boolean {
  return inFlightVerifications.has(flightKey(userId, workspaceId));
}

export function isHostOnlineForAutoVerify(
  userId: string,
  host: HostRow,
  now = Date.now(),
): boolean {
  if (isHostDisabled(host.config)) return false;
  if (host.config.kind === "local") return true;
  if (host.config.kind !== "ssh") return false;

  const connection = observedConnectionFor(userId, host.id);
  if (connection?.state.status === "auth-required") return false;
  const providers = enabledHostProviders(host.config);
  const providerProbes = providers.map((provider) =>
    latestProviderProbe(userId, host.id, provider),
  );
  const connectivity = projectHostConnectivity({
    kind: host.config.kind,
    enabled: host.config.enabled,
    providers,
    connectionStatus: connection?.state.status ?? "unknown",
    errorKind: connection?.state.errorKind ?? null,
    telemetry: peekHostTelemetry(userId, host.id),
    providerProbes,
  });
  if (connectivity.hostReachable) return true;

  const notedAt = recentReachableHosts.get(hostKey(userId, host.id));
  if (
    notedAt !== undefined &&
    now - notedAt <= RECENT_REACHABLE_TTL_MS &&
    connection?.state.status !== "offline"
  ) {
    return true;
  }
  return false;
}

function statusForVerifyErrorCode(code: HostPathErrorCode): number {
  if (
    code === "invalid_path" ||
    code === "path_mapping_missing" ||
    code === "path_outside_scope"
  ) {
    return 400;
  }
  if (code === "permission_denied") return 403;
  if (code === "host_offline") return 502;
  return 409;
}

function toScopeErrorCode(code: WorkspaceVerifyErrorCode): ScopeErrorCode {
  if (code === "conflict" || code === "host_disabled") return "path_unverified";
  return code;
}

/**
 * Run one bounded, read-only Host path probe and persist the adapter report.
 * Deduplicated single-flight per `(userId, workspaceId)` so concurrent clicks,
 * background verification, and session/terminal launches never spam SSH probes.
 */
export function verifyWorkspacePath(
  userId: string,
  workspaceId: string,
  runtime: HostPathReportRuntime = {},
): Promise<VerifyWorkspaceSuccess> {
  const workspace = getWorkspace(userId, workspaceId);
  if (!workspace) {
    return Promise.reject(
      new WorkspaceVerifyError(404, "not_found", "workspace not found"),
    );
  }
  const host = getHost(userId, workspace.hostId);
  if (!host) {
    return Promise.reject(
      new WorkspaceVerifyError(404, "not_found", "workspace host not found"),
    );
  }
  if (isHostDisabled(host.config)) {
    const payload = disabledHostPayload();
    return Promise.reject(
      new WorkspaceVerifyError(409, "host_disabled", payload.error, payload),
    );
  }

  const key = flightKey(userId, workspace.id);
  const existing = inFlightVerifications.get(key);
  if (existing) return existing;

  const task = (async (): Promise<VerifyWorkspaceSuccess> => {
    const currentWorkspace = getWorkspace(userId, workspace.id);
    if (!currentWorkspace) {
      throw new WorkspaceVerifyError(404, "not_found", "workspace not found");
    }
    const currentHost = getHost(userId, currentWorkspace.hostId);
    if (!currentHost) {
      throw new WorkspaceVerifyError(404, "not_found", "workspace host not found");
    }
    if (isHostDisabled(currentHost.config)) {
      const payload = disabledHostPayload();
      throw new WorkspaceVerifyError(409, "host_disabled", payload.error, payload);
    }

    const mappingBefore = getPathMappingForWorkspace(userId, currentWorkspace.id);
    const hostUpdatedAt = currentHost.updatedAt;
    try {
      const report = await reportHostPath(
        currentHost.config,
        currentWorkspace.cwd,
        runtime,
      );
      const commit = commitVerifiedPathReport(
        userId,
        currentHost,
        currentWorkspace,
        report,
        mappingBefore,
        hostUpdatedAt,
      );
      if (commit.conflict) {
        throw new WorkspaceVerifyError(
          409,
          "conflict",
          "Host, Workspace or path mapping changed during verification; retry",
        );
      }
      if (currentHost.config.kind === "ssh") {
        noteHostReachable(userId, currentHost.id);
      }
      return { workspace: commit.workspace, mapping: commit.mapping };
    } catch (error) {
      if (error instanceof WorkspaceVerifyError) throw error;
      const semantic = hostPathSemanticsFrom(currentHost.config);
      const code: HostPathErrorCode =
        error instanceof HostPathReportError || error instanceof HostPathError
          ? error.code
          : "host_offline";
      const message =
        error instanceof HostPathReportError || error instanceof HostPathError
          ? error.message
          : "host path report failed";
      // Only a definite "this path is not a usable Workspace root" may revoke an
      // existing verified mapping. Transport, authentication and capability
      // failures say nothing about the path; overwriting the mapping there would
      // silently strip path authority and delete media tokens on a temporary
      // outage.
      const deterministicPathRejection =
        code === "invalid_path" ||
        code === "path_unverified" ||
        code === "path_outside_scope" ||
        code === "permission_denied";
      const preserveVerifiedMapping =
        mappingBefore?.state === "verified" && !deterministicPathRejection;
      if (!preserveVerifiedMapping) {
        recordFailedPathVerification(
          userId,
          currentHost,
          currentWorkspace,
          mappingBefore,
          hostUpdatedAt,
          {
            platform: semantic.platform,
            caseSensitivity: semantic.caseSensitivity,
            homePath: semantic.homePath,
            errorCode: code,
            error: message,
          },
        );
      }
      throw new WorkspaceVerifyError(statusForVerifyErrorCode(code), code, message);
    }
  })().finally(() => {
    if (inFlightVerifications.get(key) === task) {
      inFlightVerifications.delete(key);
    }
  });

  inFlightVerifications.set(key, task);
  return task;
}

/**
 * Default automatic verification when a Workspace is added or imported:
 * - Local Hosts verify immediately before returning so valid directories are
 *   ready right away (and invalid/denied paths record their truthful error).
 * - Online SSH Hosts trigger a single-flight background probe without blocking
 *   the HTTP response.
 * - Offline/disabled/unsupported Hosts stay untouched.
 */
export async function autoVerifyWorkspaceOnRegister(
  userId: string,
  host: HostRow,
  workspace: WorkspaceRow,
  options: { runtime?: HostPathReportRuntime; awaitSsh?: boolean } = {},
): Promise<WorkspaceRow> {
  if (isHostDisabled(host.config)) return workspace;
  const existing = getPathMappingForWorkspace(userId, workspace.id);
  if (existing?.state === "verified") return workspace;

  if (host.config.kind === "local") {
    try {
      const verified = await verifyWorkspacePath(
        userId,
        workspace.id,
        options.runtime,
      );
      return verified.workspace;
    } catch {
      return getWorkspace(userId, workspace.id) ?? workspace;
    }
  }

  if (host.config.kind === "ssh" && isHostOnlineForAutoVerify(userId, host)) {
    const pending = verifyWorkspacePath(userId, workspace.id, options.runtime).catch(
      () => null,
    );
    if (options.awaitSsh) {
      const result = await pending;
      return result?.workspace ?? getWorkspace(userId, workspace.id) ?? workspace;
    }
  }
  return workspace;
}

export async function autoVerifyWorkspacesOnRegister(
  userId: string,
  workspaces: readonly WorkspaceRow[],
  options: { runtime?: HostPathReportRuntime; awaitSsh?: boolean } = {},
): Promise<WorkspaceRow[]> {
  const results: WorkspaceRow[] = [];
  for (const workspace of workspaces) {
    const host = getHost(userId, workspace.hostId);
    if (!host) {
      results.push(workspace);
      continue;
    }
    results.push(
      await autoVerifyWorkspaceOnRegister(userId, host, workspace, options),
    );
  }
  return results;
}

function inferredSemanticsForRegisteredLookup(
  host: HostRow,
  candidatePath: string,
): HostPathSemantics {
  const configured = hostPathSemanticsFrom(host.config);
  if (configured.platform !== "unknown" && configured.caseSensitivity !== "unknown") {
    return configured;
  }
  const looksWin =
    /^[A-Za-z]:[\\/]/.test(candidatePath) || /^\\\\[^\\]+\\[^\\]+/.test(candidatePath);
  const platform =
    configured.platform !== "unknown"
      ? configured.platform
      : looksWin
        ? "win32"
        : "posix";
  const caseSensitivity =
    configured.caseSensitivity !== "unknown"
      ? configured.caseSensitivity
      : platform === "win32"
        ? "insensitive"
        : "sensitive";
  return {
    platform,
    caseSensitivity,
    homePath: configured.homePath,
  };
}

function findRegisteredWorkspaceCoveringCwd(
  userId: string,
  host: HostRow,
  candidateCwd: string,
): WorkspaceRow | null {
  const candidate = String(candidateCwd ?? "").trim();
  if (!candidate) return null;
  const semantics = inferredSemanticsForRegisteredLookup(host, candidate);
  let normalizedCandidate: string;
  try {
    normalizedCandidate = normalizeHostAbsolutePath(candidate, semantics);
  } catch {
    return null;
  }

  let best: WorkspaceRow | null = null;
  let bestRootLen = -1;
  for (const workspace of listWorkspaces(userId)) {
    if (workspace.hostId !== host.id) continue;
    let normalizedRoot: string;
    try {
      normalizedRoot = normalizeHostAbsolutePath(workspace.cwd, semantics);
    } catch {
      continue;
    }
    if (!isHostPathWithinScope(normalizedRoot, normalizedCandidate, semantics)) {
      continue;
    }
    if (normalizedRoot.length > bestRootLen) {
      best = workspace;
      bestRootLen = normalizedRoot.length;
    }
  }
  return best;
}

/**
 * Transparent on-demand verification for an explicit Workspace action (session
 * launch, terminal open, exec, memory, media). Fast-paths already-verified
 * Workspaces, auto-verifies `unverified` Workspaces on online local/SSH Hosts,
 * and fails closed on every genuine error (missing path, permission denied,
 * offline host, auth required, or path/tenant violation).
 */
export async function ensureVerifiedWorkspaceScope(
  userId: string,
  host: HostRow,
  workspaceId: string,
  runtime: HostPathReportRuntime = {},
): Promise<VerifiedWorkspaceScope> {
  try {
    return verifiedWorkspaceScope(userId, host, workspaceId);
  } catch (error) {
    if (!(error instanceof WorkspaceScopeError) || error.code !== "path_unverified") {
      throw error;
    }
    if (!isHostOnlineForAutoVerify(userId, host)) {
      const connection = observedConnectionFor(userId, host.id);
      if (connection?.state.status === "auth-required") {
        throw new WorkspaceScopeError(
          "host_auth_required",
          "host requires authentication before verifying this workspace",
        );
      }
      if (connection?.state.status === "offline") {
        throw new WorkspaceScopeError(
          "host_offline",
          "host is offline; reconnect it before verifying this workspace",
        );
      }
      throw error;
    }
    try {
      const verified = await verifyWorkspacePath(userId, workspaceId, runtime);
      return verifiedWorkspaceScope(userId, host, verified.workspace.id);
    } catch (verifyError) {
      if (verifyError instanceof WorkspaceVerifyError) {
        throw new WorkspaceScopeError(
          toScopeErrorCode(verifyError.code),
          verifyError.message,
        );
      }
      throw verifyError;
    }
  }
}

/**
 * Transparent on-demand verification for a bare `cwd` that falls inside an
 * ALREADY REGISTERED Workspace on an online local/SSH Host. Unregistered paths
 * are never auto-registered here and continue to fail closed.
 */
export async function ensureVerifiedWorkspaceScopeForCwd(
  userId: string,
  host: HostRow,
  candidateCwd: string,
  runtime: HostPathReportRuntime = {},
): Promise<{ scope: VerifiedWorkspaceScope; target: string }> {
  try {
    return verifiedWorkspaceScopeForCwd(userId, host, candidateCwd);
  } catch (error) {
    if (!(error instanceof WorkspaceScopeError) || error.code !== "path_unverified") {
      throw error;
    }
    const registered = findRegisteredWorkspaceCoveringCwd(userId, host, candidateCwd);
    if (!registered) throw error;

    if (!isHostOnlineForAutoVerify(userId, host)) {
      const connection = observedConnectionFor(userId, host.id);
      if (connection?.state.status === "auth-required") {
        throw new WorkspaceScopeError(
          "host_auth_required",
          "host requires authentication before verifying this workspace",
        );
      }
      if (connection?.state.status === "offline") {
        throw new WorkspaceScopeError(
          "host_offline",
          "host is offline; reconnect it before verifying this workspace",
        );
      }
      throw error;
    }

    try {
      await verifyWorkspacePath(userId, registered.id, runtime);
      return verifiedWorkspaceScopeForCwd(userId, host, candidateCwd);
    } catch (verifyError) {
      if (verifyError instanceof WorkspaceVerifyError) {
        throw new WorkspaceScopeError(
          toScopeErrorCode(verifyError.code),
          verifyError.message,
        );
      }
      throw verifyError;
    }
  }
}
