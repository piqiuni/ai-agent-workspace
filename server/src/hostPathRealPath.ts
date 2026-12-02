import fs from "node:fs";
import type { HostPathSemantics } from "./contracts.js";
import type { HostConfig } from "./db.js";
import { WorkspaceScopeError, type VerifiedWorkspaceScope } from "./hostPathScope.js";
import { isHostPathWithinScope, normalizeHostAbsolutePath } from "./hostPath.js";
import { runRemoteAsync, type RemoteAsyncResult } from "./rpc/host-connection.js";

/**
 * Final, Host-side containment check for an already lexical-scoped path.
 *
 * `hostPathScope.ts` decides whether a path is inside the verified root by
 * string rules. A symlink inside that root can still resolve outside it, so a
 * Host adapter must resolve both the root and the target before any read.
 */

export interface HostPathRealPathRuntime {
  /** Test seam for deterministic SSH fixtures. */
  runRemoteAsync?: (
    config: HostConfig,
    command: string[],
    timeoutMs?: number,
    connectTimeoutSeconds?: number,
  ) => Promise<RemoteAsyncResult>;
}

const SSH_REALPATH_SCRIPT = `
set -eu
root=$1
target=$2
resolve() {
  if command -v realpath >/dev/null 2>&1; then
    realpath -- "$1"
  elif command -v readlink >/dev/null 2>&1 && readlink -f -- "$1" >/dev/null 2>&1; then
    readlink -f -- "$1"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' -- "$1"
  else
    return 5
  fi
}
[ -d "$root" ] || exit 6
real_root=$(resolve "$root") || exit 5
[ -e "$target" ] || exit 4
real_target=$(resolve "$target") || exit 5
printf 'root=%s\n' "$real_root"
printf 'target=%s\n' "$real_target"
`;

export function sameHostPath(left: string, right: string, semantics: HostPathSemantics): boolean {
  const normalizedLeft = normalizeHostAbsolutePath(left, semantics);
  const normalizedRight = normalizeHostAbsolutePath(right, semantics);
  if (semantics.caseSensitivity === "insensitive") {
    return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase();
  }
  return normalizedLeft === normalizedRight;
}

function localRealPath(path: string): string {
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(path)
      : fs.realpathSync(path);
  } catch {
    throw new WorkspaceScopeError(
      "path_unverified",
      "workspace path does not exist or cannot be resolved on this Host",
    );
  }
}

function parseLines(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return values;
}

async function sshRealPaths(
  config: HostConfig,
  root: string,
  target: string,
  runtime: HostPathRealPathRuntime,
): Promise<{ root: string; target: string }> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(config, ["sh", "-c", SSH_REALPATH_SCRIPT, "sh", root, target], 20_000, 10);
  if (result.code === 4 || result.code === 6) {
    throw new WorkspaceScopeError(
      "path_unverified",
      "workspace path does not exist or cannot be resolved on this Host",
    );
  }
  if (result.code === 5) {
    throw new WorkspaceScopeError(
      "platform_unsupported",
      "Host cannot resolve real paths with the available read-only tools",
    );
  }
  if (!result.ok) {
    throw new WorkspaceScopeError(
      "host_offline",
      result.timedOut ? "Host path check timed out" : "Host path check failed",
    );
  }
  const values = parseLines(result.stdout);
  const reportedRoot = values.get("root") ?? "";
  const reportedTarget = values.get("target") ?? "";
  if (!reportedRoot || !reportedTarget) {
    throw new WorkspaceScopeError("path_unverified", "Host did not report resolved paths");
  }
  return { root: reportedRoot, target: reportedTarget };
}

/**
 * Resolve the real path of both the verified Workspace root and the requested
 * file, then require the file to stay inside that root. The returned path is
 * the resolved path the caller should read.
 */
export async function verifyScopedHostRealPath(
  config: HostConfig,
  scope: VerifiedWorkspaceScope,
  absolutePath: string,
  runtime: HostPathRealPathRuntime = {},
): Promise<string> {
  let realRoot: string;
  let realTarget: string;
  if (config.kind === "local") {
    realRoot = localRealPath(scope.root);
    realTarget = localRealPath(absolutePath);
  } else if (config.kind === "ssh") {
    const resolved = await sshRealPaths(config, scope.root, absolutePath, runtime);
    realRoot = resolved.root;
    realTarget = resolved.target;
  } else {
    throw new WorkspaceScopeError(
      "platform_unsupported",
      `${config.kind} Hosts cannot verify symlink containment yet`,
    );
  }

  try {
    if (!sameHostPath(scope.root, realRoot, scope.semantics)) {
      throw new WorkspaceScopeError(
        "path_unverified",
        "workspace root changed since it was verified",
      );
    }
    if (!isHostPathWithinScope(realRoot, realTarget, scope.semantics)) {
      throw new WorkspaceScopeError(
        "path_outside_scope",
        "path resolves outside the verified workspace root",
      );
    }
    return normalizeHostAbsolutePath(realTarget, scope.semantics);
  } catch (error) {
    if (error instanceof WorkspaceScopeError) throw error;
    throw new WorkspaceScopeError("path_unverified", "workspace path check failed");
  }
}
