import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HostRow } from "./db.js";
import { getWorkspace, listWorkspaces } from "./db.js";
import { isHostDisabled } from "./hostDisabled.js";
import { verifyScopedHostRealPath } from "./hostPathRealPath.js";
import {
  LocalArtifactScopeError,
  resolveLocalFallbackArtifactPath,
} from "./localArtifactScope.js";
import {
  ensureLocalWorkspaceForCwd,
  ensureLocalWorkspaceMappingVerified,
  resolveScopedHostPath,
  verifiedWorkspaceScope,
  verifiedWorkspaceScopeContaining,
  WorkspaceScopeError,
  type VerifiedWorkspaceScope,
} from "./hostPathScope.js";
import { extensionOf } from "./sessions.js";

const MAX_LOCAL_FILE_PATH_LENGTH = 4096;

export const DANGEROUS_DEFAULT_OPEN_EXTENSIONS = new Set([
  "exe",
  "bat",
  "cmd",
  "com",
  "ps1",
  "psm1",
  "psd1",
  "vbs",
  "vbe",
  "js",
  "jse",
  "wsf",
  "wsh",
  "msc",
  "msi",
  "msp",
  "mst",
  "scr",
  "pif",
  "hta",
  "cpl",
  "jar",
  "app",
  "command",
  "dmg",
  "pkg",
  "deb",
  "rpm",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ksh",
  "csh",
  "reg",
  "inf",
  "lnk",
  "url",
  "scf",
  "dll",
  "sys",
  "drv",
  "ocx",
  "vb",
  "application",
  "gadget",
]);

export class LocalFileActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = "LocalFileActionError";
  }
}

export type LocalFileActionKind = "reveal" | "open-default";

export type LocalFileLauncher = (
  kind: LocalFileActionKind,
  realPath: string,
  platform: NodeJS.Platform,
) => void;

function buildLaunchSpec(
  kind: LocalFileActionKind,
  realPath: string,
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (kind === "reveal") {
    if (platform === "win32") {
      return { command: "explorer.exe", args: [`/select,${realPath}`] };
    }
    if (platform === "darwin") {
      return { command: "open", args: ["-R", realPath] };
    }
    return { command: "xdg-open", args: [path.dirname(realPath)] };
  }
  if (platform === "win32") {
    return {
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", realPath],
    };
  }
  if (platform === "darwin") {
    return { command: "open", args: [realPath] };
  }
  return { command: "xdg-open", args: [realPath] };
}

function defaultLocalFileLauncher(
  kind: LocalFileActionKind,
  realPath: string,
  platform: NodeJS.Platform,
): void {
  const { command, args } = buildLaunchSpec(kind, realPath, platform);
  const child = execFile(
    command,
    args,
    { shell: false, windowsHide: false },
    () => {
      /* detached shell launcher; explorer.exe may exit non-zero even on success */
    },
  );
  child.on("error", () => {
    /* ignore detached spawn error after validation */
  });
  child.unref();
}

let activeLauncher: LocalFileLauncher = defaultLocalFileLauncher;

export function setLocalFileLauncherForTest(launcher: LocalFileLauncher | null): void {
  activeLauncher = launcher ?? defaultLocalFileLauncher;
}

export function launchRevealLocalFile(
  realPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  activeLauncher("reveal", realPath, platform);
}

export function launchOpenDefaultLocalFile(
  realPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  activeLauncher("open-default", realPath, platform);
}

export function isDangerousDefaultOpenPath(filePath: string): boolean {
  const base = path.basename(filePath);
  if (!base || /[.\s]$/.test(base) || base.includes(":")) return true;
  const ext = extensionOf(base);
  return ext ? DANGEROUS_DEFAULT_OPEN_EXTENSIONS.has(ext) : false;
}

export function assertSafeDefaultOpenFile(filePath: string): void {
  if (isDangerousDefaultOpenPath(filePath)) {
    throw new LocalFileActionError(
      "refusing to open potentially executable file with default application",
      403,
      "forbidden_file_type",
    );
  }
}

function isBroadFilesystemRoot(realPath: string): boolean {
  const normalized = realPath.replace(/\\/g, "/");
  return (
    normalized === "/" ||
    /^[A-Za-z]:\/?$/.test(normalized) ||
    /^\/\/[^/]+\/[^/]+\/?$/.test(normalized)
  );
}

function resolveWithOptionalCwdFallback(
  rawPath: string,
  scope: VerifiedWorkspaceScope,
  cwd: string | null,
): string {
  const primary = resolveScopedHostPath(rawPath, scope, cwd);
  if (
    cwd &&
    !fs.existsSync(primary) &&
    !/^(?:workspace:|[A-Za-z]:[\\/]|\/|~|file:\/\/)/i.test(rawPath)
  ) {
    const rootCandidate = resolveScopedHostPath(rawPath, scope, null);
    if (fs.existsSync(rootCandidate)) return rootCandidate;
  }
  return primary;
}

export async function resolveLocalScopedFile(input: {
  userId: string;
  host: HostRow;
  rawPath: string;
  cwd?: string | null;
  workspaceId?: string | null;
  requireRegularFile?: boolean;
}): Promise<{ realPath: string; scope: VerifiedWorkspaceScope | null }> {
  const { userId, host } = input;
  if (isHostDisabled(host.config)) {
    throw new LocalFileActionError("host is disabled", 409, "host_disabled");
  }
  if (host.config.kind !== "local") {
    throw new LocalFileActionError(
      "local file actions are only supported on local Hosts",
      409,
      "platform_unsupported",
    );
  }
  const rawPath = String(input.rawPath ?? "").trim();
  if (
    !rawPath ||
    rawPath.length > MAX_LOCAL_FILE_PATH_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(rawPath)
  ) {
    throw new LocalFileActionError(
      "path must be a non-empty path without control characters",
      400,
      "invalid_path",
    );
  }

  const workspaceId = String(input.workspaceId ?? "").trim();
  const cwd = String(input.cwd ?? "").trim() || null;

  let scope: VerifiedWorkspaceScope | null = null;
  let realPath: string;

  try {
    let lexicalPath: string;
    if (workspaceId) {
      const workspace = getWorkspace(userId, workspaceId);
      if (workspace && workspace.hostId === host.id) {
        ensureLocalWorkspaceMappingVerified(userId, host, workspace);
      }
      scope = verifiedWorkspaceScope(userId, host, workspaceId);
      lexicalPath = resolveWithOptionalCwdFallback(rawPath, scope, cwd);
    } else if (cwd) {
      ({ scope } = ensureLocalWorkspaceForCwd(userId, host, cwd));
      lexicalPath = resolveWithOptionalCwdFallback(rawPath, scope, cwd);
    } else {
      for (const workspace of listWorkspaces(userId)) {
        if (workspace.hostId === host.id) {
          ensureLocalWorkspaceMappingVerified(userId, host, workspace);
        }
      }
      scope = verifiedWorkspaceScopeContaining(userId, host, rawPath);
      lexicalPath = resolveScopedHostPath(rawPath, scope, null);
    }

    realPath = await verifyScopedHostRealPath(host.config, scope, lexicalPath);
  } catch (error) {
    const requestedWorkspace = workspaceId ? getWorkspace(userId, workspaceId) : null;
    const crossHostWorkspace = Boolean(requestedWorkspace && requestedWorkspace.hostId !== host.id);
    if (
      !crossHostWorkspace &&
      error instanceof WorkspaceScopeError &&
      (error.code === "path_outside_scope" || error.code === "path_unverified")
    ) {
      const fallback = resolveLocalFallbackArtifactPath(userId, host, rawPath, {
        requireRegularFile: input.requireRegularFile,
      });
      if (fallback) {
        realPath = fallback.realPath;
        scope = fallback.workspaceId ? verifiedWorkspaceScope(userId, host, fallback.workspaceId) : null;
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  if (isBroadFilesystemRoot(realPath)) {
    throw new LocalFileActionError("refusing to operate on broad root", 403, "forbidden_path");
  }

  const stat = fs.statSync(realPath, { throwIfNoEntry: false });
  if (!stat) {
    throw new LocalFileActionError("file does not exist on local host", 404, "not_found");
  }
  if (input.requireRegularFile && !stat.isFile()) {
    throw new LocalFileActionError("target path is not a file", 400, "invalid_path");
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new LocalFileActionError("target path is not a file or directory", 400, "invalid_path");
  }

  return { realPath, scope };
}

export function isWorkspaceScopeOrActionError(
  error: unknown,
): error is WorkspaceScopeError | LocalFileActionError | LocalArtifactScopeError {
  return (
    error instanceof WorkspaceScopeError ||
    error instanceof LocalFileActionError ||
    error instanceof LocalArtifactScopeError
  );
}
