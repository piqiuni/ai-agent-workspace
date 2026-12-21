import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  HostCaseSensitivity,
  HostPathErrorCode,
  HostPathSemantics,
  HostPlatform,
} from "./contracts.js";
import {
  getPathMappingForWorkspace,
  insertWorkspace,
  listWorkspaces,
  savePathMapping,
  type HostRow,
  type WorkspaceRow,
} from "./db.js";
import { listTaskWorkspaces } from "./db/taskWorkspaces.js";
import { env } from "./env.js";
import {
  expandHostHomePath,
  HostPathError,
  isHostPathWithinScope,
  normalizeHostAbsolutePath,
} from "./hostPath.js";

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

const SENSITIVE_DIR_SEGMENTS = [
  "/.ssh/",
  "/.gnupg/",
  "/.aws/",
  "/.kube/",
  "/.antigravity_tools/accounts/",
];

const SENSITIVE_BASENAMES = new Set([
  "secret.key",
  "hub.db",
  "hub.db-wal",
  "hub.db-shm",
  "auth.json",
  "accounts.json",
  "antigravity-oauth-token",
  "jetski-standalone-oauth-token",
  "oauth_creds.json",
  ".credentials.json",
  "id_rsa",
  "id_rsa.pub",
  "id_ed25519",
  "id_ecdsa",
]);

const SENSITIVE_EXT_RE = /\.(?:pem|key|pfx|p12)$/i;

export class LocalArtifactScopeError extends Error {
  readonly code: HostPathErrorCode | "not_found";
  readonly status: number;

  constructor(code: HostPathErrorCode | "not_found", message: string) {
    super(message);
    this.name = "LocalArtifactScopeError";
    this.code = code;
    this.status = code === "not_found" ? 404 : code === "path_unverified" ? 409 : code === "invalid_path" ? 400 : 403;
  }
}

export function localHostScopeSemantics(): HostPathSemantics {
  const platform: HostPlatform = process.platform === "win32" ? "win32" : "posix";
  const caseSensitivity: HostCaseSensitivity =
    process.platform === "win32" ? "insensitive" : "sensitive";
  const homePath = os.homedir().trim() || null;
  return { platform, caseSensitivity, homePath };
}

export function isRestrictedSystemOrRootDir(normalized: string, semantics: HostPathSemantics): boolean {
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

export function isAbsoluteExplicitLocalInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("workspace:")) return false;
  if (/^(?:file:\/\/|~(?:[\\/]|$)|[A-Za-z]:[\\/]|\/)/i.test(trimmed)) return true;
  return false;
}

export function isSensitiveLocalSecretPath(normalizedPath: string): boolean {
  const posix = normalizedPath.replace(/\\/g, "/");
  const lower = posix.toLowerCase();
  const base = path.posix.basename(lower);
  if (SENSITIVE_BASENAMES.has(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if ((base === ".env" || base.startsWith(".env.")) && base !== ".env.example" && base !== ".env.sample") {
    return true;
  }
  for (const segment of SENSITIVE_DIR_SEGMENTS) {
    if (lower.includes(segment) || lower.endsWith(segment.slice(0, -1))) return true;
  }
  if (lower.endsWith("/.antigravity_tools/accounts.json")) return true;

  // Never expose Hub's own dataDir files outside `<dataDir>/uploads`.
  try {
    const dataNorm = normalizeRealPathLexical(path.resolve(env.dataDir));
    const uploadsNorm = normalizeRealPathLexical(path.resolve(env.dataDir, "uploads"));
    const dataLower = dataNorm.replace(/\\/g, "/").toLowerCase();
    const uploadsLower = uploadsNorm.replace(/\\/g, "/").toLowerCase();
    if (
      (lower === dataLower || lower.startsWith(`${dataLower}/`)) &&
      !(lower === uploadsLower || lower.startsWith(`${uploadsLower}/`))
    ) {
      return true;
    }
  } catch {
    /* ignore unresolvable dataDir */
  }
  return false;
}

function normalizeRealPathLexical(target: string): string {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(target)
      : fs.realpathSync(target);
  } catch {
    return target;
  }
}

function realExistingDirectory(rawDir: string): string | null {
  try {
    const stat = fs.statSync(rawDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return null;
    const real = normalizeRealPathLexical(rawDir);
    return normalizeHostAbsolutePath(real, localHostScopeSemantics());
  } catch {
    return null;
  }
}

function realExistingTarget(rawPath: string): string | null {
  try {
    const stat = fs.statSync(rawPath, { throwIfNoEntry: false });
    if (!stat) return null;
    const real = normalizeRealPathLexical(rawPath);
    return normalizeHostAbsolutePath(real, localHostScopeSemantics());
  } catch {
    return null;
  }
}

export function trustedLocalAgentRoots(envMap: NodeJS.ProcessEnv = process.env): string[] {
  const home = (envMap.USERPROFILE || envMap.HOME || os.homedir() || "").trim();
  const codexHome = (envMap.CODEX_HOME || (home ? path.join(home, ".codex") : "")).trim();
  const paseoHome = (envMap.PASEO_HOME || (home ? path.join(home, ".paseo") : "")).trim();
  const agyBrainDir = (
    envMap.ANTIGRAVITY_BRAIN_DIR ||
    (home ? path.join(home, ".gemini", "antigravity-cli", "brain") : "")
  ).trim();

  const candidates = [
    agyBrainDir,
    home ? path.join(home, ".gemini", "antigravity-cli", "brain") : "",
    home ? path.join(home, ".gemini", "antigravity") : "",
    codexHome ? path.join(codexHome, "generated_images") : "",
    codexHome ? path.join(codexHome, "attachments") : "",
    codexHome ? path.join(codexHome, "tmp") : "",
    codexHome ? path.join(codexHome, "notes") : "",
    paseoHome ? path.join(paseoHome, "uploads") : "",
    paseoHome ? path.join(paseoHome, "desktop-attachments") : "",
    path.join(env.dataDir, "uploads"),
  ].filter(Boolean);

  const semantics = localHostScopeSemantics();
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const dir of candidates) {
    const norm = realExistingDirectory(dir);
    if (!norm || isRestrictedSystemOrRootDir(norm, semantics)) continue;
    const key = semantics.caseSensitivity === "insensitive" ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(norm);
  }
  return resolved;
}

function stripExplicitScheme(raw: string): string {
  let out = raw.trim();
  if (/^sandbox:/i.test(out)) out = out.replace(/^sandbox:/i, "");
  else if (/^file:\/\//i.test(out)) out = out.replace(/^file:\/\//i, "");
  if (/^\/+[A-Za-z]:[\\/]/.test(out)) {
    out = out.replace(/^\/+([A-Za-z]:[\\/])/, "$1");
  }
  return out;
}

function findOrVerifyWorkspaceContaining(
  userId: string,
  host: HostRow,
  realTarget: string,
  semantics: HostPathSemantics,
): WorkspaceRow | null {
  let bestWs: WorkspaceRow | null = null;
  let bestLen = -1;

  for (const ws of listWorkspaces(userId)) {
    if (ws.hostId !== host.id) continue;
    const wsRoot = realExistingDirectory(ws.cwd);
    if (!wsRoot || isRestrictedSystemOrRootDir(wsRoot, semantics)) continue;
    if (!isHostPathWithinScope(wsRoot, realTarget, semantics)) continue;
    if (wsRoot.length > bestLen) {
      bestWs = ws;
      bestLen = wsRoot.length;
    }
  }
  if (bestWs) {
    const existing = getPathMappingForWorkspace(userId, bestWs.id);
    if (!existing || existing.state !== "verified") {
      savePathMapping({
        userId,
        hostId: host.id,
        workspaceId: bestWs.id,
        localRoot: bestWs.cwd,
        hostRoot: realExistingDirectory(bestWs.cwd) ?? bestWs.cwd,
        state: "verified",
        platform: semantics.platform,
        caseSensitivity: semantics.caseSensitivity,
        homePath: semantics.homePath,
        verifiedAt: Date.now(),
        errorCode: null,
        error: null,
      });
    }
    return bestWs;
  }

  try {
    const taskWorkspaces = listTaskWorkspaces(userId, { hostId: host.id, includeArchived: true });
    for (const tw of taskWorkspaces) {
      for (const dir of [tw.worktreePath, tw.projectCwd]) {
        if (!dir) continue;
        const twRoot = realExistingDirectory(dir);
        if (!twRoot || isRestrictedSystemOrRootDir(twRoot, semantics)) continue;
        if (!isHostPathWithinScope(twRoot, realTarget, semantics)) continue;
        let created: WorkspaceRow;
        try {
          created = insertWorkspace({
            id: crypto.randomUUID(),
            userId,
            projectId: null,
            hostId: host.id,
            cwd: twRoot,
            branch: tw.branchName,
            kind: "checkout",
            parentWorkspaceId: null,
          });
        } catch {
          const existing = listWorkspaces(userId).find(
            (w) => w.hostId === host.id && realExistingDirectory(w.cwd)?.toLowerCase() === twRoot.toLowerCase(),
          );
          if (!existing) continue;
          created = existing;
        }
        savePathMapping({
          userId,
          hostId: host.id,
          workspaceId: created.id,
          localRoot: twRoot,
          hostRoot: twRoot,
          state: "verified",
          platform: semantics.platform,
          caseSensitivity: semantics.caseSensitivity,
          homePath: semantics.homePath,
          verifiedAt: Date.now(),
          errorCode: null,
          error: null,
        });
        return created;
      }
    }
  } catch {
    /* task_workspaces table may not be initialized in isolated fixtures */
  }
  return null;
}

export interface LocalFallbackResolution {
  realPath: string;
  scopeType: "workspace" | "local-artifact";
  workspaceId: string | null;
}

/**
 * Resolve an explicit absolute local path outside the current session workspace
 * when it belongs either to another verified local Workspace/Task Workspace on
 * this Host or to a trusted local agent artifact root (e.g., AGY brain images).
 * Never runs for SSH/remote hosts or relative/`workspace:` paths.
 */
export function resolveLocalFallbackArtifactPath(
  userId: string,
  host: HostRow,
  rawPath: string,
  options: { requireRegularFile?: boolean; envMap?: NodeJS.ProcessEnv } = {},
): LocalFallbackResolution | null {
  if (host.config.kind !== "local") return null;
  if (!isAbsoluteExplicitLocalInput(rawPath)) return null;

  const semantics = localHostScopeSemantics();
  let candidate = stripExplicitScheme(rawPath);
  try {
    candidate = expandHostHomePath(candidate, semantics);
    candidate = normalizeHostAbsolutePath(candidate, semantics);
  } catch (error) {
    if (error instanceof HostPathError) return null;
    throw error;
  }

  const realTarget = realExistingTarget(candidate);
  if (!realTarget) return null;
  if (isRestrictedSystemOrRootDir(realTarget, semantics)) return null;
  if (isSensitiveLocalSecretPath(realTarget)) {
    throw new LocalArtifactScopeError(
      "path_outside_scope",
      "refusing to open sensitive credential or database path",
    );
  }
  if (options.requireRegularFile) {
    const stat = fs.statSync(realTarget, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
  }

  const matchedWorkspace = findOrVerifyWorkspaceContaining(userId, host, realTarget, semantics);
  if (matchedWorkspace) {
    return { realPath: realTarget, scopeType: "workspace", workspaceId: matchedWorkspace.id };
  }

  const trustedRoots = trustedLocalAgentRoots(options.envMap);
  for (const root of trustedRoots) {
    if (isHostPathWithinScope(root, realTarget, semantics)) {
      return { realPath: realTarget, scopeType: "local-artifact", workspaceId: null };
    }
  }

  return null;
}

/** Re-verify a stored `local-artifact` MediaRef on read. */
export interface VerifiedLocalArtifactPath {
  realPath: string;
  root: string;
  semantics: HostPathSemantics;
}

export function verifyLocalArtifactPathScope(
  userId: string,
  host: HostRow,
  storedPath: string,
  envMap: NodeJS.ProcessEnv = process.env,
): VerifiedLocalArtifactPath {
  if (host.config.kind !== "local") {
    throw new LocalArtifactScopeError(
      "path_outside_scope",
      "local artifact media is restricted to local Hosts",
    );
  }
  const semantics = localHostScopeSemantics();
  const realTarget = realExistingTarget(storedPath);
  if (!realTarget) {
    throw new LocalArtifactScopeError("not_found", "local artifact does not exist");
  }
  if (isRestrictedSystemOrRootDir(realTarget, semantics) || isSensitiveLocalSecretPath(realTarget)) {
    throw new LocalArtifactScopeError(
      "path_outside_scope",
      "stored artifact path is restricted",
    );
  }
  const trustedRoots = trustedLocalAgentRoots(envMap);
  const trustedRoot = trustedRoots.find((root) =>
    isHostPathWithinScope(root, realTarget, semantics),
  );
  if (trustedRoot) {
    return { realPath: realTarget, root: trustedRoot, semantics };
  }
  const workspace = findOrVerifyWorkspaceContaining(userId, host, realTarget, semantics);
  const workspaceRoot = workspace ? realExistingDirectory(workspace.cwd) : null;
  if (workspaceRoot) {
    return { realPath: realTarget, root: workspaceRoot, semantics };
  }
  throw new LocalArtifactScopeError(
    "path_outside_scope",
    "stored artifact path is outside trusted local artifact roots",
  );
}

export function verifyLocalArtifactPath(
  userId: string,
  host: HostRow,
  storedPath: string,
  envMap: NodeJS.ProcessEnv = process.env,
): string {
  return verifyLocalArtifactPathScope(userId, host, storedPath, envMap).realPath;
}
