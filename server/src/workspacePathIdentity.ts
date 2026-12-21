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

function lexicalFallback(value: string, platform: HostPlatform): string {
  if (platform === "win32") {
    const normalized = value.replace(/\//g, "\\").replace(/\\+/g, "\\");
    if (/^[A-Za-z]:\\/.test(normalized)) return normalized.toUpperCase();
    if (normalized.startsWith("\\\\")) return normalized;
    return normalized.replace(/\\+$/, "") || normalized;
  }
  const normalized = value.replace(/\/+/g, "/").replace(/\/+$/, "");
  return normalized || "/";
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
 * Canonical lexical identity used by duplicate detection and verification
 * diagnostics. Host-reported semantics take precedence; legacy rows retain the
 * PR #473 path-shape fallback so existing Workspaces stay recognizable before
 * a Host probe reports explicit semantics.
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
      : raw && looksLikeWindowsPath(raw)
        ? "win32"
        : "posix";
  const caseSensitivity: HostCaseSensitivity =
    config.caseSensitivity === "sensitive" || config.caseSensitivity === "insensitive"
      ? config.caseSensitivity
      : platform === "posix"
        ? "sensitive"
        : "insensitive";
  if (!raw) {
    return {
      comparablePath: "",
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
    normalizedPath = lexicalFallback(raw, platform);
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

export function sameCanonicalWorkspacePath(
  left: string,
  right: string,
  config?: WorkspaceIdentityHostConfig | null,
): boolean {
  const normalizedLeft = canonicalWorkspacePathIdentity(left, config);
  const normalizedRight = canonicalWorkspacePathIdentity(right, config);
  return normalizedLeft !== "" && normalizedLeft === normalizedRight;
}
