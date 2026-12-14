import fs from "node:fs";
import type { HostPathSemantics } from "./contracts.js";
import type { HostConfig } from "./db.js";
import {
  isHostPathWithinScope,
  normalizeHostAbsolutePath,
} from "./hostPath.js";
import {
  bindWorkspaceMemoryDocument,
  WORKSPACE_MEMORY_DOCUMENTS,
  type MemoryDocumentRead,
  type WorkspaceMemoryDocumentName,
} from "./memoryScope.js";
import {
  runRemoteAsync,
  type RemoteAsyncResult,
} from "./rpc/host-connection.js";

/**
 * Bounded, read-only projection of canonical Markdown memory files.
 *
 * Only `AGENTS.md` and `PROJECT_MEMORY.md` are read, only from a verified
 * Workspace root, and never more than 64 KiB per file. The adapter returns
 * per-file status rather than inventing content when a file is missing,
 * unreadable, or a symlink.
 */

export const MAX_MEMORY_DOCUMENT_BYTES = 64 * 1024;

export type MemoryReadErrorCode =
  | "invalid_path"
  | "path_unverified"
  | "platform_unsupported"
  | "host_offline";

const STATUS_BY_CODE: Record<MemoryReadErrorCode, number> = {
  invalid_path: 400,
  path_unverified: 409,
  platform_unsupported: 409,
  host_offline: 502,
};

export class MemoryReadError extends Error {
  readonly code: MemoryReadErrorCode;
  readonly status: number;

  constructor(code: MemoryReadErrorCode, message: string) {
    super(message);
    this.name = "MemoryReadError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}

export interface MemoryReadScope {
  workspaceId: string;
  root: string;
  semantics: HostPathSemantics;
}

export interface MemoryReadRuntime {
  /** Test seam for deterministic SSH fixtures. */
  runRemoteAsync?: (
    config: HostConfig,
    command: string[],
    timeoutMs?: number,
    connectTimeoutSeconds?: number,
  ) => Promise<RemoteAsyncResult>;
}

const SSH_MEMORY_SCRIPT = `
set -e
root=$1
shift
if [ ! -d "$root" ]; then
  exit 3
fi
cd "$root"
for rel in "$@"; do
  if [ -L "$rel" ]; then
    printf '@@MEMORY:%s:symlink\\n' "$rel"
    continue
  fi
  if [ ! -e "$rel" ]; then
    printf '@@MEMORY:%s:missing\\n' "$rel"
    continue
  fi
  if [ ! -f "$rel" ] || [ ! -r "$rel" ]; then
    printf '@@MEMORY:%s:error:not_a_readable_file\\n' "$rel"
    continue
  fi
  size=$(wc -c < "$rel" | tr -d '[:space:]')
  printf '@@MEMORY:%s:present:%s\\n' "$rel" "$size"
  dd if="$rel" bs=1 count=${MAX_MEMORY_DOCUMENT_BYTES} 2>/dev/null
  printf '@@MEMORYEND:%s\\n' "$rel"
done
`;

function controlCharacters(value: string): boolean {
  return /[\u0000-\u001f]/.test(value);
}

function emptyRead(
  name: WorkspaceMemoryDocumentName,
  status: MemoryDocumentRead["status"],
  error: string | null,
): MemoryDocumentRead {
  return {
    name,
    status,
    bytes: null,
    truncated: false,
    text: null,
    error,
  };
}

function boundedRead(
  name: WorkspaceMemoryDocumentName,
  absPath: string,
  root: string,
  semantics: HostPathSemantics,
): MemoryDocumentRead {
  const lstat = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!lstat) return emptyRead(name, "missing", null);
  if (lstat.isSymbolicLink()) {
    return emptyRead(name, "error", "symlink_not_allowed");
  }
  if (!lstat.isFile()) {
    return emptyRead(name, "error", "not_a_file");
  }

  let canonical: string;
  try {
    canonical = typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(absPath)
      : fs.realpathSync(absPath);
    normalizeHostAbsolutePath(canonical, semantics);
  } catch {
    return emptyRead(name, "error", "unreadable_path");
  }
  if (!isHostPathWithinScope(root, canonical, semantics)) {
    return emptyRead(name, "error", "outside_workspace_root");
  }

  try {
    const handle = fs.openSync(canonical, "r");
    try {
      const chunk = Buffer.alloc(MAX_MEMORY_DOCUMENT_BYTES);
      const read = fs.readSync(handle, chunk, 0, MAX_MEMORY_DOCUMENT_BYTES, 0);
      return {
        name,
        status: "present",
        bytes: lstat.size,
        truncated: lstat.size > MAX_MEMORY_DOCUMENT_BYTES,
        text: chunk.subarray(0, read).toString("utf8"),
        error: null,
      };
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return emptyRead(name, "error", "read_failed");
  }
}

function localRead(
  scope: MemoryReadScope,
  names: WorkspaceMemoryDocumentName[],
): MemoryDocumentRead[] {
  const stat = fs.statSync(scope.root, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new MemoryReadError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  return names.map((name) =>
    boundedRead(
      name,
      bindWorkspaceMemoryDocument(name, {
        workspaceId: scope.workspaceId,
        root: scope.root,
        semantics: scope.semantics,
      }),
      scope.root,
      scope.semantics,
    ),
  );
}

function parseSshReads(
  stdout: string,
  names: WorkspaceMemoryDocumentName[],
): MemoryDocumentRead[] {
  const reads: MemoryDocumentRead[] = [];
  for (const name of names) {
    const header = `@@MEMORY:${name}:`;
    const headerIndex = stdout.indexOf(header);
    if (headerIndex < 0) {
      reads.push(emptyRead(name, "error", "memory_adapter_missing_result"));
      continue;
    }
    const lineEnd = stdout.indexOf("\n", headerIndex);
    if (lineEnd < 0) {
      reads.push(emptyRead(name, "error", "memory_adapter_malformed_result"));
      continue;
    }
    const fields = stdout.slice(headerIndex, lineEnd).split(":");
    const state = fields[2] ?? "";
    if (state === "missing") {
      reads.push(emptyRead(name, "missing", null));
      continue;
    }
    if (state === "symlink") {
      reads.push(emptyRead(name, "error", "symlink_not_allowed"));
      continue;
    }
    if (state === "error") {
      reads.push(emptyRead(name, "error", fields[3] || "read_failed"));
      continue;
    }
    if (state !== "present") {
      reads.push(emptyRead(name, "error", "memory_adapter_malformed_result"));
      continue;
    }

    const bytes = Number(fields[3]);
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      reads.push(emptyRead(name, "error", "memory_adapter_malformed_size"));
      continue;
    }
    const contentStart = lineEnd + 1;
    const endMarker = `@@MEMORYEND:${name}`;
    const contentEnd = stdout.lastIndexOf(endMarker, stdout.length);
    if (contentEnd < contentStart) {
      reads.push(emptyRead(name, "error", "memory_adapter_malformed_result"));
      continue;
    }
    reads.push({
      name,
      status: "present",
      bytes,
      truncated: bytes > MAX_MEMORY_DOCUMENT_BYTES,
      text: stdout.slice(contentStart, contentEnd),
      error: null,
    });
  }
  return reads;
}

async function sshRead(
  config: HostConfig,
  scope: MemoryReadScope,
  names: WorkspaceMemoryDocumentName[],
  runtime: MemoryReadRuntime,
): Promise<MemoryDocumentRead[]> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(
    config,
    ["sh", "-c", SSH_MEMORY_SCRIPT, "sh", scope.root, ...names],
    20_000,
    10,
  );
  if (result.code === 3) {
    throw new MemoryReadError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  if (!result.ok) {
    throw new MemoryReadError(
      "host_offline",
      result.timedOut ? "memory read timed out" : "memory read failed",
    );
  }
  return parseSshReads(result.stdout, names);
}

export function readLocalWorkspaceMemoryDocuments(
  scope: MemoryReadScope,
  names: WorkspaceMemoryDocumentName[] = [...WORKSPACE_MEMORY_DOCUMENTS],
): MemoryDocumentRead[] {
  if (!scope.root || controlCharacters(scope.root)) throw new MemoryReadError("invalid_path", "Invalid workspace root");
  return localRead(scope, names);
}

export async function readWorkspaceMemoryDocuments(
  config: HostConfig,
  scope: MemoryReadScope,
  runtime: MemoryReadRuntime = {},
  names: WorkspaceMemoryDocumentName[] = [...WORKSPACE_MEMORY_DOCUMENTS],
): Promise<MemoryDocumentRead[]> {
  if (typeof scope.root !== "string" || scope.root.trim() === "") {
    throw new MemoryReadError("invalid_path", "workspace root must be a non-empty string");
  }
  if (controlCharacters(scope.root)) {
    throw new MemoryReadError(
      "invalid_path",
      "workspace root must not contain control characters",
    );
  }

  if (config.kind === "local") return localRead(scope, names);
  if (config.kind === "ssh") return sshRead(config, scope, names, runtime);
  throw new MemoryReadError(
    "platform_unsupported",
    `${config.kind} hosts do not support verified Markdown memory reads yet`,
  );
}
