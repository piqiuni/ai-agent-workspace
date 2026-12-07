import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import type {
  HostCaseSensitivity,
  HostPathErrorCode,
  HostPathSemantics,
  HostPlatform,
} from "./contracts.js";
import {
  getPathMappingForWorkspace,
  getWorkspace,
  insertWorkspace,
  listWorkspaces,
  savePathMapping,
  type HostRow,
  type MediaRefRow,
  type PathMappingRow,
  type WorkspaceRow,
} from "./db.js";
import {
  HostPathError,
  expandHostHomePath,
  isHostPathWithinScope,
  normalizeHostAbsolutePath,
  resolveWorkspaceRef,
  type WorkspacePathContext,
} from "./hostPath.js";

/**
 * Authorization for paths that must live inside a verified Workspace mapping.
 *
 * `hostPath.ts` stays purely lexical. This module is the single place that
 * combines a verified `PathMapping` with lexical resolution, so media and
 * session input cannot drift into separate interpretations of scope.
 */

export type ScopeErrorCode = HostPathErrorCode | "not_found";

const STATUS_BY_CODE: Record<ScopeErrorCode, number> = {
  invalid_path: 400,
  path_mapping_missing: 400,
  path_unverified: 409,
  path_outside_scope: 403,
  platform_unknown: 409,
  platform_unsupported: 409,
  host_offline: 502,
  not_found: 404,
};

export class WorkspaceScopeError extends Error {
  readonly code: ScopeErrorCode;
  readonly status: number;

  constructor(code: ScopeErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceScopeError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}

export interface VerifiedWorkspaceScope {
  workspaceId: string;
  hostId: string;
  root: string;
  semantics: HostPathSemantics;
  mapping: PathMappingRow;
}

function asScopeError(error: unknown): never {
  if (error instanceof HostPathError) {
    throw new WorkspaceScopeError(error.code, error.message);
  }
  throw error;
}

function localRealDirectory(rawPath: string): string | null {
  const candidate = String(rawPath ?? "").trim();
  if (!candidate || /[\u0000-\u001f\u007f]/.test(candidate)) return null;
  const stat = fs.statSync(candidate, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return null;
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(candidate)
      : fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

function localHostScopeSemantics(): HostPathSemantics {
  const platform: HostPlatform = process.platform === "win32" ? "win32" : "posix";
  const caseSensitivity: HostCaseSensitivity =
    process.platform === "win32" ? "insensitive" : "sensitive";
  const homePath = os.homedir().trim() || null;
  return { platform, caseSensitivity, homePath };
}

const RESTRICTED_WIN_DIRS = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "system volume information",
  "$recycle.bin",
  "recovery",
]);

const RESTRICTED_POSIX_PREFIXES = [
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

function isRestrictedSystemOrRootDir(normalized: string, semantics: HostPathSemantics): boolean {
  const posixLike = normalized.replace(/\\/g, "/");
  if (posixLike === "/" || /^[A-Za-z]:\/?$/.test(posixLike) || /^\/\/[^/]+\/[^/]+\/?$/.test(posixLike)) {
    return true;
  }
  if (semantics.platform === "win32") {
    const driveMatch = /^[A-Za-z]:\/([^/]+)/.exec(posixLike);
    if (driveMatch && RESTRICTED_WIN_DIRS.has(driveMatch[1]!.toLowerCase())) {
      return true;
    }
    return false;
  }
  const lower = posixLike.toLowerCase();
  return RESTRICTED_POSIX_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

/**
 * Auto-verify a Workspace on a `local` Host whenever its `cwd` exists on disk
 * as a real directory. Remote Hosts never pass through here and keep explicit
 * adapter verification.
 */
export function ensureLocalWorkspaceMappingVerified(
  userId: string,
  host: HostRow,
  workspace: WorkspaceRow,
): PathMappingRow | null {
  if (host.config.kind !== "local") return null;
  if (workspace.userId !== userId || workspace.hostId !== host.id) return null;
  const realRoot = localRealDirectory(workspace.cwd);
  if (!realRoot) return null;

  const semantics = localHostScopeSemantics();
  let normalizedRoot: string;
  try {
    normalizedRoot = normalizeHostAbsolutePath(realRoot, semantics);
  } catch {
    return null;
  }

  const existing = getPathMappingForWorkspace(userId, workspace.id);
  if (
    existing &&
    existing.state === "verified" &&
    existing.hostRoot === normalizedRoot &&
    existing.platform === semantics.platform &&
    existing.caseSensitivity === semantics.caseSensitivity
  ) {
    return existing;
  }

  return savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: normalizedRoot,
    hostRoot: normalizedRoot,
    state: "verified",
    platform: semantics.platform,
    caseSensitivity: semantics.caseSensitivity,
    homePath: semantics.homePath,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
}

/**
 * Match or register-and-verify a real existing directory on a `local` Host
 * for session `cwd`-scoped reads (media mount, reveal, open-default).
 */
export function ensureLocalWorkspaceForCwd(
  userId: string,
  host: HostRow,
  rawCwd: string,
): { workspace: WorkspaceRow; scope: VerifiedWorkspaceScope } {
  if (host.config.kind !== "local") {
    throw new WorkspaceScopeError(
      "platform_unsupported",
      "automatic workspace verification is only supported on local Hosts",
    );
  }
  const candidate = String(rawCwd ?? "").trim();
  if (!candidate || /[\u0000-\u001f\u007f]/.test(candidate) || !isAbsolutePathLike(candidate)) {
    throw new WorkspaceScopeError("invalid_path", "cwd must be an absolute directory path");
  }
  const semantics = localHostScopeSemantics();
  let normalizedInput: string;
  try {
    normalizedInput = normalizeHostAbsolutePath(candidate, semantics);
  } catch (error) {
    return asScopeError(error);
  }
  if (isRestrictedSystemOrRootDir(normalizedInput, semantics)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "filesystem roots and system directories cannot be used as a workspace scope",
    );
  }
  const realDir = localRealDirectory(normalizedInput);
  if (!realDir) {
    throw new WorkspaceScopeError(
      "path_unverified",
      "cwd does not exist as a directory on this Host",
    );
  }
  const normalizedReal = normalizeHostAbsolutePath(realDir, semantics);
  if (isRestrictedSystemOrRootDir(normalizedReal, semantics)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "resolved directory points to a restricted system or root path",
    );
  }

  const hostWorkspaces = listWorkspaces(userId).filter((entry) => entry.hostId === host.id);
  let matched: WorkspaceRow | null = null;
  let matchedRootLength = -1;
  for (const entry of hostWorkspaces) {
    const entryReal = localRealDirectory(entry.cwd);
    if (!entryReal) continue;
    let entryNorm: string;
    try {
      entryNorm = normalizeHostAbsolutePath(entryReal, semantics);
    } catch {
      continue;
    }
    if (!isHostPathWithinScope(entryNorm, normalizedReal, semantics)) continue;
    if (entryNorm.length > matchedRootLength) {
      matched = entry;
      matchedRootLength = entryNorm.length;
    }
  }

  if (matched) {
    ensureLocalWorkspaceMappingVerified(userId, host, matched);
    return {
      workspace: matched,
      scope: verifiedWorkspaceScope(userId, host, matched.id),
    };
  }

  let workspace: WorkspaceRow;
  try {
    workspace = insertWorkspace({
      id: crypto.randomUUID(),
      userId,
      projectId: null,
      hostId: host.id,
      cwd: normalizedReal,
      branch: null,
      kind: "checkout",
      parentWorkspaceId: null,
    });
  } catch {
    const raced = listWorkspaces(userId).find((entry) => {
      if (entry.hostId !== host.id) return false;
      try {
        return sameHostPath(entry.cwd, normalizedReal, semantics);
      } catch {
        return false;
      }
    });
    if (!raced) {
      throw new WorkspaceScopeError("path_unverified", "could not register local workspace directory");
    }
    workspace = raced;
  }

  ensureLocalWorkspaceMappingVerified(userId, host, workspace);
  return {
    workspace,
    scope: verifiedWorkspaceScope(userId, host, workspace.id),
  };
}

/** Resolve one user's Workspace only if its Host verification is still valid. */
export function verifiedWorkspaceScope(
  userId: string,
  host: HostRow,
  workspaceId: string,
): VerifiedWorkspaceScope {
  const id = String(workspaceId ?? "").trim();
  if (!id) {
    throw new WorkspaceScopeError(
      "path_mapping_missing",
      "workspaceId is required for a scoped Host path",
    );
  }
  const workspace = getWorkspace(userId, id);
  if (!workspace) {
    throw new WorkspaceScopeError("not_found", "workspace not found");
  }
  if (workspace.hostId !== host.id) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "workspace belongs to a different Host",
    );
  }
  const mapping = getPathMappingForWorkspace(userId, id);
  if (!mapping || mapping.state !== "verified" || !mapping.hostRoot) {
    throw new WorkspaceScopeError(
      "path_unverified",
      "workspace root has not been verified on this Host",
    );
  }
  if (mapping.platform === "unknown" || mapping.caseSensitivity === "unknown") {
    throw new WorkspaceScopeError(
      mapping.platform === "unknown" ? "platform_unknown" : "platform_unsupported",
      "host path semantics are not specific enough for scope checks",
    );
  }
  return {
    workspaceId: id,
    hostId: host.id,
    root: mapping.hostRoot,
    semantics: {
      platform: mapping.platform,
      caseSensitivity: mapping.caseSensitivity,
      homePath: mapping.homePath,
    },
    mapping,
  };
}

function effectiveCaseSensitivity(semantics: HostPathSemantics): HostPathSemantics {
  if (semantics.platform === "win32" && semantics.caseSensitivity !== "insensitive") {
    return { ...semantics, caseSensitivity: "insensitive" };
  }
  return semantics;
}

function sameHostPath(left: string, right: string, semantics: HostPathSemantics): boolean {
  try {
    const effective = effectiveCaseSensitivity(semantics);
    const normalizedLeft = normalizeHostAbsolutePath(left, effective);
    const normalizedRight = normalizeHostAbsolutePath(right, effective);
    if (effective.caseSensitivity === "insensitive") {
      return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
    }
    return normalizedLeft === normalizedRight;
  } catch (error) {
    return asScopeError(error);
  }
}

/** Every Workspace on this Host whose PathMapping is currently verified. */
export function verifiedWorkspaceScopes(
  userId: string,
  host: HostRow,
): VerifiedWorkspaceScope[] {
  const scopes: VerifiedWorkspaceScope[] = [];
  for (const workspace of listWorkspaces(userId)) {
    if (workspace.hostId !== host.id) continue;
    try {
      scopes.push(verifiedWorkspaceScope(userId, host, workspace.id));
    } catch (error) {
      if (error instanceof WorkspaceScopeError) continue;
      throw error;
    }
  }
  return scopes;
}

/**
 * Resolve path authority from an already registered root. The caller may have
 * remembered the root from a session summary, but that memory is only a lookup
 * key: the returned scope still comes from a current verified PathMapping.
 */
export function verifiedWorkspaceScopeForRoot(
  userId: string,
  host: HostRow,
  candidateRoot: string,
): VerifiedWorkspaceScope {
  const candidate = String(candidateRoot ?? "").trim();
  if (!candidate) {
    throw new WorkspaceScopeError("path_mapping_missing", "cwd is required");
  }
  for (const scope of verifiedWorkspaceScopes(userId, host)) {
    try {
      if (sameHostPath(scope.root, candidate, scope.semantics)) return scope;
    } catch (error) {
      if (error instanceof WorkspaceScopeError && error.code === "invalid_path") continue;
      throw error;
    }
  }
  throw new WorkspaceScopeError(
    "path_unverified",
    "cwd does not match a verified workspace root on this Host",
  );
}

/**
 * Resolve a bare cwd against verified Workspaces on this Host, accepting either
 * an exact Workspace root (case/slash normalized on Windows) or a subdirectory
 * contained inside a verified Workspace root. Throws `path_unverified` when no
 * verified Workspace covers the path.
 */
export function verifiedWorkspaceScopeForCwd(
  userId: string,
  host: HostRow,
  candidateCwd: string,
): { scope: VerifiedWorkspaceScope; target: string } {
  const candidate = String(candidateCwd ?? "").trim();
  if (!candidate) {
    throw new WorkspaceScopeError("path_mapping_missing", "cwd is required");
  }
  const scopes = verifiedWorkspaceScopes(userId, host);
  let best: { scope: VerifiedWorkspaceScope; target: string; rootLength: number } | null = null;

  for (const scope of scopes) {
    const effective = effectiveCaseSensitivity(scope.semantics);
    let normalizedCandidate: string;
    let normalizedRoot: string;
    try {
      normalizedCandidate = normalizeHostAbsolutePath(candidate, effective);
      normalizedRoot = normalizeHostAbsolutePath(scope.root, effective);
    } catch (error) {
      if (error instanceof HostPathError) continue;
      throw error;
    }
    if (!isHostPathWithinScope(normalizedRoot, normalizedCandidate, effective)) {
      continue;
    }
    if (!best || normalizedRoot.length > best.rootLength) {
      best = {
        scope: { ...scope, semantics: effective },
        target: normalizedCandidate,
        rootLength: normalizedRoot.length,
      };
    }
  }

  if (best) return { scope: best.scope, target: best.target };
  throw new WorkspaceScopeError(
    "path_unverified",
    "cwd does not match a verified workspace root on this Host",
  );
}

/**
 * Resolve the most specific verified Workspace that contains a path. A session
 * cwd from a provider transcript may be a subdirectory of a registered root;
 * containment is still derived from a current PathMapping, never from the path
 * itself.
 */
export function verifiedWorkspaceScopeContaining(
  userId: string,
  host: HostRow,
  candidatePath: string,
): VerifiedWorkspaceScope {
  const candidate = String(candidatePath ?? "").trim();
  if (!candidate) {
    throw new WorkspaceScopeError("path_mapping_missing", "cwd is required");
  }
  const scopes = verifiedWorkspaceScopes(userId, host);
  if (scopes.length === 0) {
    throw new WorkspaceScopeError(
      "path_unverified",
      "no verified workspace is registered on this Host; register and verify a workspace, then retry",
    );
  }

  let best: VerifiedWorkspaceScope | null = null;
  let bestRootLength = -1;
  let candidateWasCheckable = false;
  for (const scope of scopes) {
    let normalizedCandidate: string;
    let normalizedRoot: string;
    try {
      normalizedCandidate = normalizeHostAbsolutePath(candidate, scope.semantics);
      normalizedRoot = normalizeHostAbsolutePath(scope.root, scope.semantics);
    } catch (error) {
      if (error instanceof HostPathError) continue;
      throw error;
    }
    candidateWasCheckable = true;
    if (!isHostPathWithinScope(normalizedRoot, normalizedCandidate, scope.semantics)) {
      continue;
    }
    if (normalizedRoot.length > bestRootLength) {
      best = scope;
      bestRootLength = normalizedRoot.length;
    }
  }
  if (best) return best;
  if (!candidateWasCheckable) {
    throw new WorkspaceScopeError(
      "invalid_path",
      "session cwd is not an absolute path that can be checked on this Host",
    );
  }
  throw new WorkspaceScopeError(
    "path_outside_scope",
    "session cwd is outside every verified workspace root on this Host; register and verify the workspace that contains it, then retry",
  );
}

function contextOf(scope: VerifiedWorkspaceScope): WorkspacePathContext {
  return {
    workspaceId: scope.workspaceId,
    root: scope.root,
    semantics: scope.semantics,
  };
}

function isAbsolutePathLike(value: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\/)/.test(value);
}

function stripFileScheme(value: string): string {
  let without = value.startsWith("file://") ? value.slice(7) : value;
  if (/^\/[A-Za-z]:[\\/]/.test(without)) {
    without = without.slice(1);
  }
  return without;
}

/**
 * Resolve an explicitly scoped request: absolute Host paths must stay inside
 * the verified root, `workspace:<id>/<relative>` references must target the
 * same Workspace, and plain relative paths are rooted at `baseCwd` (when
 * provided inside the verified root) or the Workspace root.
 */
export function resolveScopedHostPath(
  raw: string,
  scope: VerifiedWorkspaceScope,
  baseCwd?: string | null,
): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) {
    throw new WorkspaceScopeError("invalid_path", "path is required");
  }
  let withoutScheme = stripFileScheme(value);
  try {
    if (withoutScheme.startsWith("workspace:")) {
      return resolveWorkspaceRef(withoutScheme, contextOf(scope));
    }
    if (
      withoutScheme === "~" ||
      withoutScheme.startsWith("~/") ||
      withoutScheme.startsWith("~\\")
    ) {
      withoutScheme = expandHostHomePath(withoutScheme, scope.semantics);
    }
    if (isAbsolutePathLike(withoutScheme)) {
      const absolute = normalizeHostAbsolutePath(withoutScheme, scope.semantics);
      if (!isHostPathWithinScope(scope.root, absolute, scope.semantics)) {
        throw new HostPathError(
          "path_outside_scope",
          "path is outside the verified workspace root",
        );
      }
      return absolute;
    }
    const cleanRel = withoutScheme.replace(/^(?:\.[\\/])+/, "");
    const normalizedBase =
      typeof baseCwd === "string" && baseCwd.trim()
        ? normalizeHostAbsolutePath(baseCwd.trim(), scope.semantics)
        : null;
    if (normalizedBase && isHostPathWithinScope(scope.root, normalizedBase, scope.semantics)) {
      const resolvedInCwd = resolveWorkspaceRef(
        `workspace:${scope.workspaceId}/${cleanRel}`,
        {
          workspaceId: scope.workspaceId,
          root: normalizedBase,
          semantics: scope.semantics,
        },
      );
      if (!isHostPathWithinScope(scope.root, resolvedInCwd, scope.semantics)) {
        throw new HostPathError(
          "path_outside_scope",
          "path is outside the verified workspace root",
        );
      }
      return resolvedInCwd;
    }
    return resolveWorkspaceRef(
      `workspace:${scope.workspaceId}/${cleanRel}`,
      contextOf(scope),
    );
  } catch (error) {
    return asScopeError(error);
  }
}

/** Re-check a stored path against the Workspace's current mapping. */
export function pathWithinVerifiedScope(
  absolutePath: string,
  scope: VerifiedWorkspaceScope,
): string {
  try {
    const normalized = normalizeHostAbsolutePath(absolutePath, scope.semantics);
    if (!isHostPathWithinScope(scope.root, normalized, scope.semantics)) {
      throw new HostPathError(
        "path_outside_scope",
        "stored media path is outside the verified workspace root",
      );
    }
    return normalized;
  } catch (error) {
    return asScopeError(error);
  }
}

/**
 * A token minted inside a Workspace is valid only while that Workspace still
 * belongs to this Host and its mapping stays verified. Upload tokens are
 * Hub-written files and keep their existing `upload` scope.
 */
export function authorizeMediaRefPath(
  userId: string,
  host: HostRow,
  ref: MediaRefRow,
): string {
  if (ref.scope !== "workspace") return ref.path;
  if (!ref.workspaceId) {
    throw new WorkspaceScopeError("path_unverified", "media scope is missing a workspace id");
  }
  const scope = verifiedWorkspaceScope(userId, host, ref.workspaceId);
  return pathWithinVerifiedScope(ref.path, scope);
}
