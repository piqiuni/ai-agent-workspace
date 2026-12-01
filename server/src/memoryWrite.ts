import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { HostPathSemantics } from "./contracts.js";
import type { HostConfig } from "./db.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import {
  isHostPathWithinScope,
  normalizeHostAbsolutePath,
} from "./hostPath.js";
import { MAX_MEMORY_DOCUMENT_BYTES } from "./memoryRead.js";
import {
  MISSING_MEMORY_HASH,
  memoryBufferHash,
  memoryContentHash,
  parseProjectMemory,
  type WorkspaceMemoryDocumentName,
} from "./memoryScope.js";
import {
  runRemoteAsync,
  type RemoteAsyncResult,
} from "./rpc/host-connection.js";

/**
 * Explicit, hash-guarded Markdown memory apply.
 *
 * Only PROJECT_MEMORY.md is writable. The caller must echo the baseline hash
 * returned by diff-intent, which acts as a compare-and-swap guard: a stale,
 * repeated, or concurrently overwritten document is rejected instead of being
 * silently replaced. `AGENTS.md` remains an instruction file and is never
 * written by this adapter.
 */

export const MEMORY_APPLY_DOCUMENT = "PROJECT_MEMORY.md";
export const MAX_MEMORY_HASH_BYTES = 1024 * 1024;

export type MemoryApplyErrorCode =
  | "invalid_path"
  | "path_unverified"
  | "path_outside_scope"
  | "platform_unsupported"
  | "host_offline"
  | "rules_not_writable"
  | "document_too_large"
  | "target_not_a_file"
  | "target_symlink"
  | "baseline_mismatch"
  | "baseline_unavailable"
  | "workspace_changed"
  | "write_failed";

const STATUS_BY_CODE: Record<MemoryApplyErrorCode, number> = {
  invalid_path: 400,
  path_unverified: 409,
  path_outside_scope: 403,
  platform_unsupported: 409,
  host_offline: 502,
  rules_not_writable: 403,
  document_too_large: 400,
  target_not_a_file: 409,
  target_symlink: 409,
  baseline_mismatch: 409,
  baseline_unavailable: 409,
  workspace_changed: 409,
  write_failed: 502,
};

export class MemoryApplyError extends Error {
  readonly code: MemoryApplyErrorCode;
  readonly status: number;
  readonly currentHash?: string | null;

  constructor(
    code: MemoryApplyErrorCode,
    message: string,
    currentHash?: string | null,
  ) {
    super(message);
    this.name = "MemoryApplyError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.currentHash = currentHash;
  }
}

export interface MemoryApplyScope {
  workspaceId: string;
  projectId?: string | null;
  hostId?: string;
  root: string;
  semantics: HostPathSemantics;
}

export interface MemoryApplyRequest {
  document: WorkspaceMemoryDocumentName;
  content: string;
  baselineHash: string;
}

export interface MemoryApplyAudit {
  previouslyPresent: boolean;
  oldHash: string | null;
  newHash: string;
  oldBytes: number | null;
  newBytes: number;
  entryCount: number;
  diagnosticCount: number;
  replacedAt: number;
}

export interface MemoryApplyReceipt {
  revision: "memory-apply-v1";
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: "project_memory";
    relativePath: "PROJECT_MEMORY.md";
    scope: "workspace";
  };
  applied: true;
  confirmation: "explicit_user_confirmation";
  writeAuthority: "confirmed_user";
  automaticWrite: false;
  audit: MemoryApplyAudit;
}

export interface MemoryApplyRuntime {
  /** Test seam for deterministic SSH fixtures. */
  runRemoteAsync?: (
    config: HostConfig,
    command: string[],
    timeoutMs?: number,
    connectTimeoutSeconds?: number,
  ) => Promise<RemoteAsyncResult>;
}

export interface MemoryApplyOptions {
  /** Re-read Host enabled state and Workspace verification before writing. */
  revalidate?: () => void;
}

interface CurrentDocument {
  present: boolean;
  hash: string;
  bytes: number | null;
}

const writeTails = new Map<string, Promise<void>>();

async function acquireMemoryWriteLock(key: string): Promise<() => void> {
  const previous = writeTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  writeTails.set(key, tail);
  await previous;
  return () => {
    release();
    if (writeTails.get(key) === tail) writeTails.delete(key);
  };
}

function assertBaselineHash(value: string): void {
  if (value === MISSING_MEMORY_HASH || /^[a-f0-9]{64}$/.test(value)) return;
  throw new MemoryApplyError(
    "invalid_path",
    "baselineHash must be the diff-intent baseline hash or \"missing\"",
  );
}

/**
 * Resolve the real workspace root. A verified mapping can still point at a
 * directory that was replaced or is a symlink; resolving and re-checking keeps
 * the write inside the registered scope.
 */
function canonicalWorkspaceRoot(scope: MemoryApplyScope): string {
  const stat = fs.statSync(scope.root, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) {
    throw new MemoryApplyError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  let canonical: string;
  try {
    canonical =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(scope.root)
        : fs.realpathSync(scope.root);
    normalizeHostAbsolutePath(canonical, scope.semantics);
  } catch {
    throw new MemoryApplyError("path_unverified", "workspace root is not readable");
  }
  if (!isHostPathWithinScope(scope.root, canonical, scope.semantics)) {
    throw new MemoryApplyError(
      "path_outside_scope",
      "workspace root resolves outside the registered scope",
    );
  }
  return canonical;
}

function targetPathOf(root: string): string {
  return path.join(root, MEMORY_APPLY_DOCUMENT);
}

function readLocalCurrent(root: string): CurrentDocument {
  const target = targetPathOf(root);
  const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!lstat) return { present: false, hash: MISSING_MEMORY_HASH, bytes: null };
  if (lstat.isSymbolicLink()) {
    throw new MemoryApplyError(
      "target_symlink",
      "PROJECT_MEMORY.md must not be a symbolic link",
    );
  }
  if (!lstat.isFile()) {
    throw new MemoryApplyError("target_not_a_file", "PROJECT_MEMORY.md is not a file");
  }
  if (lstat.size > MAX_MEMORY_HASH_BYTES) {
    throw new MemoryApplyError(
      "baseline_unavailable",
      "existing PROJECT_MEMORY.md is too large to hash safely",
    );
  }
  const data = fs.readFileSync(target);
  return { present: true, hash: memoryBufferHash(data), bytes: data.byteLength };
}

function writeLocalAtomic(root: string, content: string): void {
  const target = targetPathOf(root);
  const temporary = path.join(
    root,
    `.${MEMORY_APPLY_DOCUMENT}.${crypto.randomUUID()}.tmp`,
  );
  try {
    const handle = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(handle, content, "utf8");
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch {
      /* the temporary file may already have been renamed */
    }
    throw new MemoryApplyError(
      "write_failed",
      error instanceof Error ? error.message : "memory write failed",
    );
  }
}

const SSH_MEMORY_APPLY_SCRIPT = `
set -e
root=$1
rel=$2
baseline=$3
proposed=$4
payload=$5
if [ ! -d "$root" ]; then
  exit 3
fi
cd "$root"
if [ -L "$rel" ]; then
  exit 4
fi
if [ -e "$rel" ] && { [ ! -f "$rel" ] || [ ! -r "$rel" ]; }; then
  exit 5
fi
hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
    return
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
    return
  fi
  exit 11
}
if [ -e "$rel" ]; then
  old=$(hash_file "$rel")
  old_bytes=$(wc -c < "$rel" | tr -d '[:space:]')
else
  old=missing
  old_bytes=
fi
if [ "$old" != "$baseline" ]; then
  printf '@@MEMORYAPPLY:mismatch:%s\\n' "$old"
  exit 6
fi
tmp=$(mktemp ".$rel.apply.XXXXXXXX") || exit 7
trap 'rm -f "$tmp"' EXIT
printf '%s' "$payload" | base64 -d > "$tmp" || exit 8
new=$(hash_file "$tmp")
if [ "$new" != "$proposed" ]; then
  exit 9
fi
mv -f "$tmp" "$rel" || exit 10
trap - EXIT
printf '@@MEMORYAPPLY:ok:%s:%s:%s\\n' "$old" "$new" "$old_bytes"
`;

function parseSshApply(stdout: string): {
  oldHash: string | null;
  newHash: string;
  oldBytes: number | null;
} {
  const line = stdout
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("@@MEMORYAPPLY:ok:"));
  if (!line) {
    throw new MemoryApplyError(
      "write_failed",
      "remote memory adapter did not report an apply receipt",
    );
  }
  const fields = line.split(":");
  const oldHash =
    fields[2] === MISSING_MEMORY_HASH || !fields[2] ? null : fields[2];
  const newHash = fields[3] ?? "";
  const rawBytes = fields[4] ?? "";
  const oldBytes =
    rawBytes === "" ? null : Number.isSafeInteger(Number(rawBytes)) ? Number(rawBytes) : null;
  if (!/^[a-f0-9]{64}$/.test(newHash)) {
    throw new MemoryApplyError(
      "write_failed",
      "remote memory adapter reported a malformed receipt",
    );
  }
  return { oldHash, newHash, oldBytes };
}

async function applySsh(
  config: HostConfig,
  scope: MemoryApplyScope,
  request: MemoryApplyRequest,
  runtime: MemoryApplyRuntime,
): Promise<{ oldHash: string | null; newHash: string; oldBytes: number | null }> {
  const run = runtime.runRemoteAsync ?? runRemoteAsync;
  const result = await run(
    config,
    [
      "sh",
      "-c",
      SSH_MEMORY_APPLY_SCRIPT,
      "sh",
      scope.root,
      MEMORY_APPLY_DOCUMENT,
      request.baselineHash,
      memoryContentHash(request.content),
      Buffer.from(request.content, "utf8").toString("base64"),
    ],
    30_000,
    10,
  );

  if (result.code === 3) {
    throw new MemoryApplyError(
      "path_unverified",
      "workspace root does not exist as a directory on this host",
    );
  }
  if (result.code === 4) {
    throw new MemoryApplyError(
      "target_symlink",
      "PROJECT_MEMORY.md must not be a symbolic link",
    );
  }
  if (result.code === 5) {
    throw new MemoryApplyError(
      "target_not_a_file",
      "PROJECT_MEMORY.md is not a readable file",
    );
  }
  if (result.code === 6) {
    const mismatch = /@@MEMORYAPPLY:mismatch:([a-f0-9]{64}|missing)/.exec(
      result.stdout,
    );
    throw new MemoryApplyError(
      "baseline_mismatch",
      "PROJECT_MEMORY.md changed since the diff was proposed",
      mismatch?.[1] ?? null,
    );
  }
  if (result.code === 11) {
    throw new MemoryApplyError(
      "write_failed",
      "remote host has no sha256 utility for an atomic baseline check",
    );
  }
  if (!result.ok) {
    throw new MemoryApplyError(
      "host_offline",
      result.timedOut ? "memory apply timed out" : "memory apply failed",
    );
  }
  return parseSshApply(result.stdout);
}

export async function applyWorkspaceMemory(
  config: HostConfig,
  scope: MemoryApplyScope,
  request: MemoryApplyRequest,
  runtime: MemoryApplyRuntime = {},
  options: MemoryApplyOptions = {},
): Promise<MemoryApplyReceipt> {
  ensureHostEnabled(config);
  if (typeof scope.root !== "string" || scope.root.trim() === "") {
    throw new MemoryApplyError("invalid_path", "workspace root must be a non-empty string");
  }
  if (/[\u0000-\u001f]/.test(scope.root)) {
    throw new MemoryApplyError(
      "invalid_path",
      "workspace root must not contain control characters",
    );
  }
  if (request.document !== MEMORY_APPLY_DOCUMENT) {
    throw new MemoryApplyError(
      "rules_not_writable",
      "AGENTS.md is an instruction file and cannot be written by memory apply",
    );
  }
  if (typeof request.content !== "string" || request.content.includes("\0")) {
    throw new MemoryApplyError(
      "invalid_path",
      "content must be a string without NUL bytes",
    );
  }
  if (Buffer.byteLength(request.content, "utf8") > MAX_MEMORY_DOCUMENT_BYTES) {
    throw new MemoryApplyError(
      "document_too_large",
      `content must be at most ${MAX_MEMORY_DOCUMENT_BYTES} bytes`,
    );
  }
  assertBaselineHash(request.baselineHash);
  if (config.kind !== "local" && config.kind !== "ssh") {
    throw new MemoryApplyError(
      "platform_unsupported",
      `${config.kind} hosts do not support confirmed Markdown memory writes yet`,
    );
  }

  const release = await acquireMemoryWriteLock(
    `memory-write:${scope.workspaceId}:${request.document}`,
  );
  try {
    let current: CurrentDocument;
    if (config.kind === "local") {
      const root = canonicalWorkspaceRoot(scope);
      current = readLocalCurrent(root);
      if (current.hash !== request.baselineHash) {
        throw new MemoryApplyError(
          "baseline_mismatch",
          "PROJECT_MEMORY.md changed since the diff was proposed",
          current.hash,
        );
      }
      options.revalidate?.();
      writeLocalAtomic(root, request.content);
    } else {
      options.revalidate?.();
      const receipt = await applySsh(config, scope, request, runtime);
      current = {
        present: receipt.oldHash !== null,
        hash: receipt.oldHash ?? MISSING_MEMORY_HASH,
        bytes: receipt.oldBytes,
      };
    }

    const parsed = parseProjectMemory(request.content);
    return {
      revision: "memory-apply-v1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null,
      hostId: scope.hostId ?? "",
      document: {
        kind: "project_memory",
        relativePath: MEMORY_APPLY_DOCUMENT,
        scope: "workspace",
      },
      applied: true,
      confirmation: "explicit_user_confirmation",
      writeAuthority: "confirmed_user",
      automaticWrite: false,
      audit: {
        previouslyPresent: current.present,
        oldHash: current.present ? current.hash : null,
        newHash: memoryContentHash(request.content),
        oldBytes: current.bytes,
        newBytes: Buffer.byteLength(request.content, "utf8"),
        entryCount: parsed.entries.length,
        diagnosticCount: parsed.diagnostics.length,
        replacedAt: Date.now(),
      },
    };
  } finally {
    release();
  }
}
