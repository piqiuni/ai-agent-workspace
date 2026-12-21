import type {
  HostCaseSensitivity,
  HostPlatform,
} from "./contracts.js";
import {
  normalizeHostAbsolutePath,
} from "./hostPath.js";

export interface WorkspacePathIdentityHostConfig {
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
}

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
  /** Host-scoped identity used for duplicate detection. */
  normalized: "semantic" | "raw";
}

function identityConfig(
  config: WorkspacePathIdentityHostConfig | null | undefined,
  mapping?: WorkspacePathIdentityMapping | null,
): WorkspacePathIdentityHostConfig {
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
 * Derive a lexical identity only from the selected Host's path semantics.
 *
 * Unknown semantics deliberately fall back to the raw value. This can leave
 * legacy variants separate until a Host probe reports semantics, but it never
 * guesses from the Gateway OS or merges case-sensitive Linux directories.
 */
export function workspacePathIdentity(
  cwd: string,
  hostConfig?: WorkspacePathIdentityHostConfig | null,
  mapping?: WorkspacePathIdentityMapping | null,
): WorkspacePathIdentity {
  const raw = String(cwd ?? "").trim();
  const config = identityConfig(hostConfig, mapping);
  const platform: HostPlatform =
    config.platform === "win32" || config.platform === "posix"
      ? config.platform
      : "unknown";
  const caseSensitivity: HostCaseSensitivity =
    config.caseSensitivity === "sensitive" ||
    config.caseSensitivity === "insensitive"
      ? config.caseSensitivity
      : "unknown";

  if (platform === "unknown") {
    return {
      comparablePath: raw,
      platform,
      caseSensitivity,
      scopeKey: JSON.stringify(["raw", platform, caseSensitivity, raw]),
      normalized: "raw",
    };
  }

  try {
    const normalizedPath = normalizeHostAbsolutePath(raw, {
      platform,
      caseSensitivity,
      homePath: null,
    });
    const comparablePath =
      caseSensitivity === "insensitive" ? normalizedPath.toLowerCase() : normalizedPath;
    return {
      comparablePath,
      platform,
      caseSensitivity,
      scopeKey: JSON.stringify(["semantic", platform, caseSensitivity, comparablePath]),
      normalized: "semantic",
    };
  } catch {
    // Legacy malformed paths remain isolated instead of breaking startup.
    return {
      comparablePath: raw,
      platform,
      caseSensitivity,
      scopeKey: JSON.stringify(["raw", platform, caseSensitivity, raw]),
      normalized: "raw",
    };
  }
}

export function workspacePathIdentityForMapping(
  cwd: string,
  hostConfig?: WorkspacePathIdentityHostConfig | null,
  mapping?: WorkspacePathIdentityMapping | null,
): WorkspacePathIdentity {
  const verifiedRoot =
    mapping?.state === "verified" && typeof mapping.hostRoot === "string" && mapping.hostRoot.trim()
      ? mapping.hostRoot
      : cwd;
  return workspacePathIdentity(verifiedRoot, hostConfig, mapping);
}

export function workspacePathIdentityKey(
  hostId: string,
  identity: WorkspacePathIdentity,
): string {
  return JSON.stringify([hostId, identity.scopeKey]);
}
