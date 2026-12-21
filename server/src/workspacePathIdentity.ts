import type { HostCaseSensitivity, HostPlatform } from "./contracts.js";
import { normalizeHostAbsolutePath } from "./hostPath.js";

export interface WorkspaceIdentityHostConfig {
  platform?: HostPlatform;
  caseSensitivity?: HostCaseSensitivity;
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

/**
 * A lexical identity for duplicate detection, not a path-authorization check.
 * Host-reported semantics decide case folding when available; obvious Windows
 * drive and UNC paths use a conservative Windows fallback for legacy rows
 * whose Host has not reported its platform yet.
 */
export function canonicalWorkspacePathIdentity(
  cwd: string,
  config?: WorkspaceIdentityHostConfig | null,
): string {
  const raw = String(cwd ?? "").trim();
  if (!raw) return "";
  const platform: HostPlatform =
    config?.platform === "win32" || config?.platform === "posix"
      ? config.platform
      : looksLikeWindowsPath(raw)
        ? "win32"
        : "posix";
  const caseSensitive =
    config?.caseSensitivity === "sensitive" ||
    (platform === "posix" && config?.caseSensitivity !== "insensitive");
  let normalized: string;
  try {
    normalized = normalizeHostAbsolutePath(raw, {
      platform,
      caseSensitivity: caseSensitive ? "sensitive" : "insensitive",
      homePath: null,
    });
  } catch {
    normalized = lexicalFallback(raw, platform);
  }
  return caseSensitive ? normalized : normalized.toLowerCase();
}

export function workspacePathIdentityKey(
  hostId: string,
  cwd: string,
  config?: WorkspaceIdentityHostConfig | null,
): string {
  return `${hostId}\0${canonicalWorkspacePathIdentity(cwd, config)}`;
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
