import crypto from "node:crypto";
import path from "node:path";
import type { HostPathSemantics } from "./contracts.js";
import {
  getPathMappingForWorkspace,
  insertWorkspace,
  listWorkspaces,
  savePathMapping,
  type HostConfig,
  type HostRow,
  type WorkspaceRow,
} from "./db.js";
import { isHostPathWithinScope, normalizeHostAbsolutePath } from "./hostPath.js";
import { HostPathReportError, reportHostPath, type HostPathReportRuntime } from "./hostPathReport.js";
import { verifiedWorkspaceScope, WorkspaceScopeError, type VerifiedWorkspaceScope } from "./hostPathScope.js";
import { isSensitiveLocalSecretPath } from "./localArtifactScope.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-remote-exec.js";

const STRICT_POSIX_OS_PREFIXES = [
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
  "/system",
  "/library",
  "/private/etc",
  "/private/var",
];

function isRestrictedSshWorkspaceRoot(normalizedPosix: string): boolean {
  const clean = normalizedPosix.replace(/\/$/, "") || "/";
  if (clean === "/" || clean === "/root" || clean === "/home") return true;
  const lower = clean.toLowerCase();
  return STRICT_POSIX_OS_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

/**
 * Zero-install on-demand SSH workspace registration & verification for session CWDs.
 * Uses plain SSH `reportHostPath()` (POSIX `cd && pwd -P && uname -s`), requiring no remote CLI.
 */
export async function ensureSshWorkspaceForCwd(
  userId: string,
  host: HostRow,
  rawCwd: string,
  runtime: HostPathReportRuntime = {},
): Promise<{ workspace: WorkspaceRow; scope: VerifiedWorkspaceScope }> {
  const candidate = String(rawCwd ?? "").trim();
  if (!candidate || /[\u0000-\u001f\u007f]/.test(candidate)) {
    throw new WorkspaceScopeError("invalid_path", "cwd must be a valid non-empty path");
  }
  let report;
  try {
    report = await reportHostPath(host.config, candidate, runtime);
  } catch (error) {
    if (error instanceof HostPathReportError) {
      throw new WorkspaceScopeError(error.code, error.message);
    }
    throw error;
  }

  const semantics: HostPathSemantics = {
    platform: report.platform,
    caseSensitivity: report.caseSensitivity,
    homePath: report.homePath,
  };
  const realRoot = normalizeHostAbsolutePath(report.hostRoot, semantics);
  if (isRestrictedSshWorkspaceRoot(realRoot)) {
    throw new WorkspaceScopeError(
      "path_outside_scope",
      "filesystem roots and system directories cannot be used as a workspace scope",
    );
  }

  const hostWorkspaces = listWorkspaces(userId).filter((entry) => entry.hostId === host.id);
  let matched: WorkspaceRow | null = null;
  let matchedLen = -1;
  for (const ws of hostWorkspaces) {
    try {
      const wsNorm = normalizeHostAbsolutePath(ws.cwd, semantics);
      if (!isHostPathWithinScope(wsNorm, realRoot, semantics)) continue;
      if (wsNorm.length > matchedLen) {
        matched = ws;
        matchedLen = wsNorm.length;
      }
    } catch {
      /* ignore unnormalized entry */
    }
  }

  if (matched) {
    const existingMap = getPathMappingForWorkspace(userId, matched.id);
    if (!existingMap || existingMap.state !== "verified" || !existingMap.hostRoot) {
      savePathMapping({
        userId,
        hostId: host.id,
        workspaceId: matched.id,
        localRoot: matched.cwd,
        hostRoot: matched.cwd,
        state: "verified",
        platform: semantics.platform,
        caseSensitivity: semantics.caseSensitivity,
        homePath: semantics.homePath,
        verifiedAt: Date.now(),
        errorCode: null,
        error: null,
      });
    }
    return { workspace: matched, scope: verifiedWorkspaceScope(userId, host, matched.id) };
  }

  let workspace: WorkspaceRow;
  try {
    workspace = insertWorkspace({
      id: crypto.randomUUID(),
      userId,
      projectId: null,
      hostId: host.id,
      cwd: realRoot,
      branch: null,
      kind: "checkout",
      parentWorkspaceId: null,
    });
  } catch {
    const raced = listWorkspaces(userId).find((entry) => entry.hostId === host.id && entry.cwd === realRoot);
    if (!raced) throw new WorkspaceScopeError("path_unverified", "could not register SSH workspace directory");
    workspace = raced;
  }

  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: realRoot,
    hostRoot: realRoot,
    state: "verified",
    platform: semantics.platform,
    caseSensitivity: semantics.caseSensitivity,
    homePath: semantics.homePath,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  return { workspace, scope: verifiedWorkspaceScope(userId, host, workspace.id) };
}

const SSH_ARTIFACT_CHECK_SCRIPT = String.raw`
import json, os, sys

raw = sys.argv[1].strip()
codex_home = sys.argv[2].strip() or "~/.codex"
if raw.startswith("sandbox:"):
    raw = raw[8:]
elif raw.startswith("file://"):
    raw = raw[7:]
raw = os.path.expanduser(raw)
if not os.path.isabs(raw):
    print(json.dumps({"ok": False, "reason": "not_abs"}))
    sys.exit(0)
real_target = os.path.realpath(raw)
if not os.path.isfile(real_target):
    print(json.dumps({"ok": False, "reason": "not_file"}))
    sys.exit(0)

home = os.path.realpath(os.path.expanduser("~"))
codex = os.path.expanduser(codex_home)
roots = [
    os.path.join(home, ".gemini", "antigravity-cli", "brain"),
    os.path.join(home, ".gemini", "antigravity"),
    os.path.join(codex, "generated_images"),
    os.path.join(codex, "attachments"),
    os.path.join(codex, "tmp"),
    os.path.join(codex, "notes"),
    os.path.join(home, ".codex-hub-uploads"),
    os.path.join(home, ".claude"),
]
resolved_roots = []
for r in roots:
    try:
        if os.path.isdir(r):
            resolved_roots.append(os.path.realpath(r))
    except OSError:
        pass
try:
    for entry in os.scandir("/home"):
        if entry.is_dir():
            cand = os.path.join(entry.path, ".gemini", "antigravity-cli", "brain")
            if os.path.isdir(cand):
                resolved_roots.append(os.path.realpath(cand))
except OSError:
    pass

allowed = any(real_target == r or real_target.startswith(r + os.sep) for r in resolved_roots)
print(json.dumps({"ok": allowed, "realPath": real_target}, ensure_ascii=False))
`;

export async function resolveRemoteSshArtifactPath(
  config: HostConfig,
  rawPath: string,
  runtime: { runRemoteAsync?: (c: HostConfig, cmd: string[], t?: number, ct?: number) => Promise<RemoteAsyncResult> } = {},
): Promise<{ realPath: string } | null> {
  if (config.kind !== "ssh") return null;
  let cleaned = String(rawPath ?? "").trim();
  if (/^sandbox:/i.test(cleaned)) cleaned = cleaned.replace(/^sandbox:/i, "");
  else if (/^file:\/\//i.test(cleaned)) cleaned = cleaned.replace(/^file:\/\//i, "");
  if (!cleaned || /[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  if (!/^(?:~(?:\/|$)|\/)/.test(cleaned)) return null;

  // Lexical secret pre-check before touching remote shell
  const posixLower = cleaned.replace(/\\/g, "/").toLowerCase();
  if (isSensitiveLocalSecretPath(posixLower)) return null;

  const runner = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await runner(
    config,
    ["python3", "-c", SSH_ARTIFACT_CHECK_SCRIPT, cleaned, config.codexHome || "~/.codex"],
    15_000,
    10,
  );
  if (!result.ok) return null;
  try {
    const parsed = JSON.parse(result.stdout || "{}") as { ok?: boolean; realPath?: string };
    if (!parsed.ok || typeof parsed.realPath !== "string" || !parsed.realPath) return null;
    if (isSensitiveLocalSecretPath(parsed.realPath)) return null;
    const base = path.posix.basename(parsed.realPath.toLowerCase());
    if (base.endsWith(".token") || base.includes("oauth")) return null;
    return { realPath: parsed.realPath };
  } catch {
    return null;
  }
}
