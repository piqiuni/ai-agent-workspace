import type { HostCaseSensitivity, HostPlatform } from "./contracts.js";
import { normalizeHostAbsolutePath } from "./hostPath.js";

export interface WorkspaceIdentityHostConfig {
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
}

export type WorkspacePathIdentityHostConfig = WorkspaceIdentityHostConfig;

export interface WorkspacePathIdentityMapping {
  state: string;
  hostRoot: string | null;
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
}

export interface WorkspacePathIdentity {
  comparablePath: string;
  platform: HostPlatform;
  caseSensitivity: HostCaseSensitivity;
  /** Host-independent key for read-only cross-Host diagnostics. */
  scopeKey: string;
  normalized: "semantic" | "raw";
}

function looksLikeWindowsPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value);
}

function identityConfig(
  config: WorkspaceIdentityHostConfig | null | undefined,
  mapping?: WorkspacePathIdentityMapping | null,
): WorkspaceIdentityHostConfig {
  const verifiedMapping = mapping?.state === "verified" ? mapping : null;
  return {
    platform:
      verifiedMapping?.platform && verifiedMapping.platform !== "unknown"
        ? verifiedMapping.platform
        : config?.platform,
    caseSensitivity:
      verifiedMapping?.caseSensitivity && verifiedMapping.caseSensitivity !== "unknown"
        ? verifiedMapping.caseSensitivity
        : config?.caseSensitivity,
  };
}

/**
 * Conservative identity for creation, conflict checks, reconciliation, and
 * destructive operations. Unknown platform semantics preserve the raw string;
 * unknown case semantics normalize platform separators without folding case.
 */
export function workspacePathIdentity(
  cwd: string,
  hostConfig?: WorkspaceIdentityHostConfig | null,
  mapping?: WorkspacePathIdentityMapping | null,
): WorkspacePathIdentity {
  const raw = String(cwd ?? "").trim();
  const config = identityConfig(hostConfig, mapping);
  const platform: HostPlatform =
    config.platform === "win32" || config.platform === "posix"
      ? config.platform
      : "unknown";
  const caseSensitivity: HostCaseSensitivity =
    config.caseSensitivity === "sensitive" || config.caseSensitivity === "insensitive"
      ? config.caseSensitivity
      : "unknown";
  if (!raw || platform === "unknown") {
    return {
      comparablePath: raw,
      platform,
      caseSensitivity,
      scopeKey: JSON.stringify(["raw", platform, caseSensitivity, raw]),
      normalized: "raw",
    };
  }
  let normalizedPath: string;
  try {
    normalizedPath = normalizeHostAbsolutePath(raw, {
      platform,
      caseSensitivity,
      homePath: null,
    });
  } catch {
    return {
      comparablePath: raw,
      platform,
      caseSensitivity,
      scopeKey: JSON.stringify(["raw", platform, caseSensitivity, raw]),
      normalized: "raw",
    };
  }
  const comparablePath =
    caseSensitivity === "insensitive" ? normalizedPath.toLowerCase() : normalizedPath;
  return {
    comparablePath,
    platform,
    caseSensitivity,
    scopeKey: JSON.stringify(["semantic", platform, caseSensitivity, comparablePath]),
    normalized: "semantic",
  };
}

export function canonicalWorkspacePathIdentity(
  cwd: string,
  config?: WorkspaceIdentityHostConfig | null,
): string {
  return workspacePathIdentity(cwd, config).comparablePath;
}

export function workspacePathIdentityForMapping(
  cwd: string,
  hostConfig?: WorkspaceIdentityHostConfig | null,
  mapping?: WorkspacePathIdentityMapping | null,
): WorkspacePathIdentity {
  const verifiedRoot =
    mapping?.state === "verified" && typeof mapping.hostRoot === "string" && mapping.hostRoot.trim()
      ? mapping.hostRoot
      : cwd;
  return workspacePathIdentity(verifiedRoot, hostConfig, mapping);
}

/**
 * Read-only diagnostic identity only. UI context projection may infer the
 * obvious Windows/POSIX shape to explain legacy rows, but this helper must
 * never be used for creation, conflict resolution, reconciliation, or cleanup.
 */
export function diagnosticWorkspacePathIdentity(
  cwd: string,
  config?: WorkspaceIdentityHostConfig | null,
): WorkspacePathIdentity {
  const raw = String(cwd ?? "").trim();
  const platform: HostPlatform =
    config?.platform === "win32" || config?.platform === "posix"
      ? config.platform
      : raw && looksLikeWindowsPath(raw)
        ? "win32"
        : "posix";
  const caseSensitivity: HostCaseSensitivity =
    config?.caseSensitivity === "sensitive" ||
    config?.caseSensitivity === "insensitive"
      ? config.caseSensitivity
      : platform === "posix"
        ? "sensitive"
        : "insensitive";
  return workspacePathIdentity(raw, { platform, caseSensitivity });
}

export function workspacePathIdentityKey(
  hostId: string,
  identity: WorkspacePathIdentity,
): string;
export function workspacePathIdentityKey(
  hostId: string,
  cwd: string,
  config?: WorkspaceIdentityHostConfig | null,
  mapping?: WorkspacePathIdentityMapping | null,
): string;
export function workspacePathIdentityKey(
  hostId: string,
  identityOrCwd: WorkspacePathIdentity | string,
  config?: WorkspaceIdentityHostConfig | null,
  mapping?: WorkspacePathIdentityMapping | null,
): string {
  const identity =
    typeof identityOrCwd === "string"
      ? workspacePathIdentity(identityOrCwd, config, mapping)
      : identityOrCwd;
  return JSON.stringify([hostId, identity.scopeKey]);
}

export function diagnosticWorkspacePathIdentityKey(
  hostId: string,
  cwd: string,
  config?: WorkspaceIdentityHostConfig | null,
): string {
  return workspacePathIdentityKey(hostId, diagnosticWorkspacePathIdentity(cwd, config));
}

export function sameCanonicalWorkspacePath(
  left: string,
  right: string,
  config?: WorkspaceIdentityHostConfig | null,
): boolean {
  const normalizedLeft = canonicalWorkspacePathIdentity(left, config);
  const normalizedRight = canonicalWorkspacePathIdentity(right, config);
  return normalizedLeft !== "" && normalizedLeft === normalizedRight;
}
