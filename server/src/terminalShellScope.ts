import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type { HostPathSemantics } from "./contracts.js";
import {
  getPathMappingForWorkspace,
  insertWorkspaceIfMissing,
  listWorkspaces,
  type HostRow,
  type PathMappingRow,
  type WorkspaceRow,
} from "./db.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import { HostPathError, isHostPathWithinScope, normalizeHostAbsolutePath } from "./hostPath.js";
import { verifyScopedHostRealPath } from "./hostPathRealPath.js";
import { reportHostPath } from "./hostPathReport.js";
import {
  type ScopeErrorCode,
  verifiedWorkspaceScope,
  verifiedWorkspaceScopeForCwd,
  verifiedWorkspaceScopes,
  WorkspaceScopeError,
} from "./hostPathScope.js";
import { commitVerifiedPathReport } from "./workspaceVerification.js";

const MAX_CWD_LENGTH = 4096;

export interface ShellScopeRecoveryInfo {
  canRegisterWorkspace: boolean;
  candidateCwd: string | null;
  fallbackCwd: string | null;
}

export class ShellTerminalScopeError extends WorkspaceScopeError {
  readonly recovery: ShellScopeRecoveryInfo;

  constructor(code: ScopeErrorCode, message: string, recovery: ShellScopeRecoveryInfo) {
    super(code, message);
    this.name = "ShellTerminalScopeError";
    this.recovery = recovery;
  }
}

export interface ShellTerminalContext {
  hostId: string;
  hostKind: HostRow["config"]["kind"];
  shellSupported: boolean;
  defaultCwd: string | null;
  homePath: string | null;
  verifiedWorkspaces: Array<{ workspaceId: string; root: string }>;
}

const WINDOWS_SENSITIVE_PREFIXES = [
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "system volume information",
  "$recycle.bin",
  "recovery",
];

const POSIX_SENSITIVE_PREFIXES = [
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/var",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/system",
  "/library",
  "/private/etc",
  "/private/var",
];

export function localHostSemantics(host: HostRow): HostPathSemantics {
  const platform =
    host.config.platform === "posix" || host.config.platform === "win32"
      ? host.config.platform
      : process.platform === "win32"
        ? "win32"
        : "posix";
  const caseSensitivity =
    host.config.caseSensitivity === "sensitive"
    || host.config.caseSensitivity === "insensitive"
    || host.config.caseSensitivity === "unknown"
      ? host.config.caseSensitivity
      : platform === "win32"
        ? "insensitive"
        : process.platform === "darwin"
          ? "unknown"
          : "sensitive";
  return {
    platform,
    caseSensitivity,
    homePath:
      typeof host.config.homePath === "string" && host.config.homePath.trim()
        ? host.config.homePath.trim()
        : os.homedir() || null,
  };
}

function realPathNative(target: string): string {
  return typeof fs.realpathSync.native === "function"
    ? fs.realpathSync.native(target)
    : fs.realpathSync(target);
}

export function canonicalLocalDirectory(
  value: string | null | undefined,
  semantics: HostPathSemantics,
): string | null {
  if (!value || !value.trim()) return null;
  try {
    const normalized = normalizeHostAbsolutePath(value.trim(), semantics);
    const stat = fs.statSync(normalized, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return null;
    return normalizeHostAbsolutePath(realPathNative(normalized), semantics);
  } catch {
    return null;
  }
}

export function comparableShellPath(value: string, semantics: HostPathSemantics): string {
  const normalized = normalizeHostAbsolutePath(value, semantics);
  return semantics.platform === "win32" || semantics.caseSensitivity === "insensitive"
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Guard against registering filesystem roots, home roots, or OS system
 * directories as a verified Workspace via the one-click terminal shortcut.
 */
export function isSensitiveOrBroadPath(
  normalizedPath: string,
  semantics: HostPathSemantics,
): boolean {
  const slash = normalizedPath.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const lower = slash.toLowerCase();

  if (semantics.homePath) {
    try {
      if (
        comparableShellPath(normalizedPath, semantics)
        === comparableShellPath(semantics.homePath, semantics)
      ) {
        return true;
      }
    } catch {
      /* ignore unparseable optional homePath */
    }
  }

  if (semantics.platform === "win32") {
    if (/^[a-z]:$/i.test(slash) || /^\/\/[^/]+\/[^/]+$/.test(slash)) return true;
    if (/^[a-z]:\/users\/[^/]+$/i.test(slash)) return true;
    const driveMatch = /^[a-z]:\/(.+)$/i.exec(lower);
    if (!driveMatch) return true;
    const rest = driveMatch[1]!;
    return WINDOWS_SENSITIVE_PREFIXES.some(
      (prefix) => rest === prefix || rest.startsWith(`${prefix}/`),
    );
  }

  if (slash === "/") return true;
  if (/^\/(?:home|users)\/[^/]+$/i.test(slash) || lower === "/root") return true;
  return POSIX_SENSITIVE_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

function firstFallbackCwd(userId: string, host: HostRow): string | null {
  const scopes = verifiedWorkspaceScopes(userId, host);
  if (scopes.length > 0) return scopes[0]!.root;
  if (host.config.kind === "local") {
    const semantics = localHostSemantics(host);
    return canonicalLocalDirectory(semantics.homePath, semantics);
  }
  return null;
}

export function getShellTerminalContext(userId: string, host: HostRow): ShellTerminalContext {
  const scopes = verifiedWorkspaceScopes(userId, host);
  const semantics = host.config.kind === "local" ? localHostSemantics(host) : null;
  const homePath =
    semantics
      ? canonicalLocalDirectory(semantics.homePath, semantics)
      : host.config.homePath?.trim() || null;
  const defaultCwd = scopes[0]?.root ?? (host.config.kind === "local" ? homePath : null);
  return {
    hostId: host.id,
    hostKind: host.config.kind,
    shellSupported: host.config.kind === "local",
    defaultCwd,
    homePath,
    verifiedWorkspaces: scopes.map((scope) => ({
      workspaceId: scope.workspaceId,
      root: scope.root,
    })),
  };
}

/**
 * Authorize a shell PTY working directory strictly within ADR 0009 Verified
 * Workspace boundaries (or the local Host's own home directory). When a local
 * directory outside those roots exists and is safe to register, throws a
 * `ShellTerminalScopeError` carrying recovery metadata for one-click workspace
 * registration.
 */
export async function resolveShellTerminalCwd(
  userId: string,
  host: HostRow,
  options: { cwd?: string | null; workspaceId?: string | null } = {},
): Promise<string> {
  const workspaceId = String(options.workspaceId ?? "").trim();
  const requestedCwd = String(options.cwd ?? "").trim();

  if (workspaceId) {
    const scope = verifiedWorkspaceScope(userId, host, workspaceId);
    const target = requestedCwd
      ? normalizeHostAbsolutePath(requestedCwd, scope.semantics)
      : scope.root;
    return await verifyScopedHostRealPath(host.config, scope, target);
  }

  if (requestedCwd) {
    if (requestedCwd.length > MAX_CWD_LENGTH || /[\u0000-\u001f]/.test(requestedCwd)) {
      throw new WorkspaceScopeError("invalid_path", "cwd is malformed");
    }
    try {
      const matched = verifiedWorkspaceScopeForCwd(userId, host, requestedCwd);
      return await verifyScopedHostRealPath(host.config, matched.scope, matched.target);
    } catch (error) {
      if (!(error instanceof WorkspaceScopeError) || error.code !== "path_unverified") {
        throw error;
      }
      if (host.config.kind !== "local") {
        throw new ShellTerminalScopeError(error.code, error.message, {
          canRegisterWorkspace: false,
          candidateCwd: requestedCwd,
          fallbackCwd: firstFallbackCwd(userId, host),
        });
      }
      const semantics = localHostSemantics(host);
      let normalized: string;
      try {
        normalized = normalizeHostAbsolutePath(requestedCwd, semantics);
      } catch (pathError) {
        if (pathError instanceof HostPathError) {
          throw new WorkspaceScopeError(pathError.code, pathError.message);
        }
        throw pathError;
      }
      const realTarget = canonicalLocalDirectory(normalized, semantics);
      const realHome = canonicalLocalDirectory(semantics.homePath, semantics);
      if (realTarget && realHome && isHostPathWithinScope(realHome, realTarget, semantics)) {
        return realTarget;
      }
      const canRegisterWorkspace = Boolean(
        realTarget
        && !isSensitiveOrBroadPath(normalized, semantics)
        && !isSensitiveOrBroadPath(realTarget, semantics),
      );
      throw new ShellTerminalScopeError(
        "path_unverified",
        "cwd does not match a verified workspace root on this Host",
        {
          canRegisterWorkspace,
          candidateCwd: realTarget ?? normalized,
          fallbackCwd: firstFallbackCwd(userId, host),
        },
      );
    }
  }

  const scopes = verifiedWorkspaceScopes(userId, host);
  for (const scope of scopes) {
    try {
      return await verifyScopedHostRealPath(host.config, scope, scope.root);
    } catch {
      /* try next verified workspace */
    }
  }
  if (host.config.kind === "local") {
    const semantics = localHostSemantics(host);
    const localHome = canonicalLocalDirectory(semantics.homePath, semantics);
    if (localHome) return localHome;
  }
  throw new ShellTerminalScopeError(
    "path_unverified",
    "no verified workspace is registered on this Host; register and verify a workspace, then retry",
    {
      canRegisterWorkspace: false,
      candidateCwd: null,
      fallbackCwd: null,
    },
  );
}

/**
 * One-click ADR 0009 compliant Workspace registration + verification for an
 * explicit, user-confirmed local directory. Never bypasses verification.
 */
export async function registerAndVerifyTerminalWorkspace(
  userId: string,
  host: HostRow,
  rawCwd: string,
): Promise<{ workspace: WorkspaceRow; verification: PathMappingRow; cwd: string }> {
  ensureHostEnabled(host.config);
  if (host.config.kind !== "local") {
    throw new WorkspaceScopeError(
      "platform_unsupported",
      "one-click terminal workspace registration is only available on local Hosts",
    );
  }
  const candidate = String(rawCwd ?? "").trim();
  if (!candidate || candidate.length > MAX_CWD_LENGTH || /[\u0000-\u001f]/.test(candidate)) {
    throw new WorkspaceScopeError("invalid_path", "cwd must be a valid absolute directory path");
  }

  const semantics = localHostSemantics(host);
  let normalized: string;
  try {
    normalized = normalizeHostAbsolutePath(candidate, semantics);
  } catch (error) {
    if (error instanceof HostPathError) {
      throw new WorkspaceScopeError(error.code, error.message);
    }
    throw error;
  }
  if (isSensitiveOrBroadPath(normalized, semantics)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "filesystem roots, home directories, and system directories cannot be registered as a workspace",
    );
  }
  const realDir = canonicalLocalDirectory(normalized, semantics);
  if (!realDir) {
    throw new WorkspaceScopeError(
      "path_unverified",
      "directory does not exist or cannot be inspected on this Host",
    );
  }
  if (isSensitiveOrBroadPath(realDir, semantics)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "resolved directory points to a restricted system or root path",
    );
  }

  const targetComparable = comparableShellPath(realDir, semantics);
  let workspace = listWorkspaces(userId).find((entry) => {
    if (entry.hostId !== host.id) return false;
    try {
      return comparableShellPath(entry.cwd, semantics) === targetComparable;
    } catch {
      return false;
    }
  });

  if (!workspace) {
    workspace = insertWorkspaceIfMissing({
      id: crypto.randomUUID(),
      userId,
      projectId: null,
      hostId: host.id,
      cwd: realDir,
      branch: null,
      kind: "checkout",
      parentWorkspaceId: null,
    }).workspace;
  }

  const mappingBefore = getPathMappingForWorkspace(userId, workspace.id);
  const report = await reportHostPath(host.config, workspace.cwd);
  const commit = commitVerifiedPathReport(
    userId,
    host,
    workspace,
    report,
    mappingBefore,
    host.updatedAt,
  );
  if (commit.conflict) {
    throw new WorkspaceScopeError(
      "path_unverified",
      "Host or Workspace changed during verification; retry",
    );
  }
  return {
    workspace: commit.workspace,
    verification: commit.mapping,
    cwd: commit.mapping.hostRoot ?? realDir,
  };
}
