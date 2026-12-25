import fs from "node:fs";
import os from "node:os";
import type { HostPathSemantics } from "../contracts.js";
import type { HostRow } from "../db.js";
import {
  type ScopeErrorCode,
  verifiedWorkspaceScopeContaining,
  verifiedWorkspaceScopeForRoot,
  verifiedWorkspaceScopes,
  WorkspaceScopeError,
} from "../hostPathScope.js";
import { ensureVerifiedWorkspaceScopeForCwd } from "../workspaceAutoVerify.js";
import {
  verifyScopedHostRealPath,
  type HostPathRealPathRuntime,
} from "../hostPathRealPath.js";
import { isHostPathWithinScope, normalizeHostAbsolutePath } from "../hostPath.js";
import { MAX_TERMINAL_CWD_LENGTH } from "./types.js";

/**
 * The Gateway is the local Host's adapter, so it may use its own platform
 * semantics even when no Workspace has been verified on that Host yet.
 */
function localHostPathSemantics(host: HostRow): HostPathSemantics {
  const platform =
    host.config.platform === "posix" || host.config.platform === "win32"
      ? host.config.platform
      : process.platform === "win32"
        ? "win32"
        : "posix";
  const caseSensitivity =
    host.config.caseSensitivity === "sensitive" ||
    host.config.caseSensitivity === "insensitive" ||
    host.config.caseSensitivity === "unknown"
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
        ? host.config.homePath
        : os.homedir() || null,
  };
}

function canonicalDirectory(value: string, semantics: HostPathSemantics): string | null {
  try {
    const normalized = normalizeHostAbsolutePath(value, semantics);
    const stat = fs.statSync(normalized, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return null;
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(normalized)
      : fs.realpathSync(normalized);
  } catch {
    return null;
  }
}

function cwdError(code: ScopeErrorCode, message: string): WorkspaceScopeError {
  return new WorkspaceScopeError(code, message);
}

/**
 * A local session cwd from a transcript is not a Workspace registration, but it
 * is still bounded by the Host adapter: the directory must exist, must resolve
 * to a directory, and its canonical path must stay inside the Host home or an
 * already verified Workspace root. A symlink that leaves those roots fails.
 */
function authorizedLocalTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
): string {
  const semantics = localHostPathSemantics(host);
  const candidate = String(providerCwd ?? "").trim();
  if (!candidate) {
    throw cwdError(
      "path_mapping_missing",
      "session cwd is missing; register and verify a workspace for this session, then retry",
    );
  }
  if (candidate.length > MAX_TERMINAL_CWD_LENGTH || /[\u0000-\u001f]/.test(candidate)) {
    throw cwdError(
      "invalid_path",
      "session cwd is malformed; reopen the session from its workspace, then retry",
    );
  }

  let normalizedCandidate: string;
  try {
    normalizedCandidate = normalizeHostAbsolutePath(candidate, semantics);
  } catch (error) {
    if (error instanceof Error && error.name === "HostPathError") {
      throw cwdError(
        "invalid_path",
        "session cwd is not an absolute path on this Host; reopen the session from its workspace, then retry",
      );
    }
    throw error;
  }
  let stat: fs.Stats | undefined;
  try {
    stat = fs.statSync(normalizedCandidate, { throwIfNoEntry: false });
  } catch {
    throw cwdError(
      "path_unverified",
      "session cwd cannot be inspected on this Host; register and verify the workspace for this session, then retry",
    );
  }
  if (!stat?.isDirectory()) {
    throw cwdError(
      "path_unverified",
      "session cwd does not exist as a directory on this Host; register and verify the workspace for this session, then retry",
    );
  }

  let realCandidate: string;
  try {
    realCandidate =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(normalizedCandidate)
        : fs.realpathSync(normalizedCandidate);
  } catch {
    throw cwdError(
      "path_unverified",
      "session cwd cannot be resolved on this Host; register and verify the workspace for this session, then retry",
    );
  }

  const roots = [
    semantics.homePath,
    ...verifiedWorkspaceScopes(userId, host).map((scope) => scope.root),
  ].filter((root): root is string => typeof root === "string" && root.trim() !== "");

  let checkedRoots = 0;
  for (const root of roots) {
    const realRoot = canonicalDirectory(root, semantics);
    if (!realRoot) continue;
    checkedRoots += 1;
    try {
      if (isHostPathWithinScope(realRoot, realCandidate, semantics)) {
        return normalizeHostAbsolutePath(realCandidate, semantics);
      }
    } catch {
      /* a malformed optional root never widens the check */
    }
  }
  if (checkedRoots === 0) {
    throw cwdError(
      "path_unverified",
      "no Host home or verified workspace root is available; register and verify a workspace for this session, then retry",
    );
  }
  throw cwdError(
    "path_outside_scope",
    "session cwd resolves outside this Host's home and verified workspace roots; register and verify a workspace for this session, then retry",
  );
}

async function authorizedSshTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
  runtime: HostPathRealPathRuntime,
): Promise<string> {
  let scope;
  try {
    scope = verifiedWorkspaceScopeContaining(userId, host, providerCwd);
  } catch (error) {
    if (
      error instanceof WorkspaceScopeError &&
      (error.code === "path_unverified" || error.code === "path_outside_scope")
    ) {
      try {
        scope = (
          await ensureVerifiedWorkspaceScopeForCwd(userId, host, providerCwd, runtime)
        ).scope;
      } catch (autoError) {
        if (
          autoError instanceof WorkspaceScopeError &&
          autoError.code === "path_unverified"
        ) {
          throw error;
        }
        throw autoError;
      }
    } else {
      throw error;
    }
  }
  try {
    return await verifyScopedHostRealPath(host.config, scope, providerCwd, runtime);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) {
      if (error.code === "path_unverified") {
        throw cwdError(
          "path_unverified",
          "session cwd does not exist or cannot be resolved on this Host; verify the workspace root, then retry",
        );
      }
      if (error.code === "path_outside_scope") {
        throw cwdError(
          "path_outside_scope",
          "session cwd resolves outside the verified workspace root on this Host; register and verify the correct workspace, then retry",
        );
      }
      if (error.code === "host_offline") {
        throw cwdError(
          "host_offline",
          `${error.message}; confirm the SSH Host is online, then retry`,
        );
      }
    }
    throw error;
  }
}

/**
 * A Provider-reported cwd is a lookup key, never an unconditional grant.
 *
 * Local Hosts may start in an existing session directory as long as its real
 * path stays inside the Host home or a verified Workspace. SSH Hosts require a
 * verified Workspace mapping and re-check the remote real path. Both Terminal
 * and the Codex TUI reach this same function.
 */
export async function authorizedTerminalCwd(
  userId: string,
  host: HostRow,
  providerCwd: string,
  runtime: HostPathRealPathRuntime = {},
): Promise<string> {
  if (host.config.kind === "local") {
    return authorizedLocalTerminalCwd(userId, host, providerCwd);
  }
  if (host.config.kind === "ssh") {
    return await authorizedSshTerminalCwd(userId, host, providerCwd, runtime);
  }
  const scope = verifiedWorkspaceScopeForRoot(userId, host, providerCwd);
  return await verifyScopedHostRealPath(host.config, scope, scope.root, runtime);
}
