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
  /** Bounded wait for the cross-process apply lock (default 5s). */
  lockTimeoutMs?: number;
  /** Age after which an abandoned apply lock may be reclaimed (default 60s). */
  lockStaleMs?: number;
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

const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 60_000;
const LOCK_POLL_INTERVAL_MS = 25;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function memoryLockPath(root: string): string {
  return path.join(root, `.${MEMORY_APPLY_DOCUMENT}.apply.lock`);
}

/** Stable, non-reversible identity so diagnostics never echo a workspace path. */
function memoryRootIdentity(root: string): string {
  return crypto.createHash("sha256").update(root).digest("hex").slice(0, 12);
}

/** Error identity only: messages can embed absolute paths. */
function memoryDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

function logMemoryWriteFailure(operation: string, root: string, reason: string): void {
  try {
    process.stderr.write(
      `[memory-write] ${JSON.stringify({ operation, rootHash: memoryRootIdentity(root), reason })}\n`,
    );
  } catch {
    /* diagnostics are best-effort */
  }
}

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

/**
 * Cross-process exclusion for local memory writes. The in-process queue above
 * only serializes one Gateway; an O_EXCL lock file keeps two Gateway processes
 * from replacing the same PROJECT_MEMORY.md at once. A lock abandoned by a
 * dead process is reclaimed once its mtime is older than `lockStaleMs`.
 */
async function acquireLocalWriteLock(
  root: string,
  runtime: MemoryApplyRuntime,
): Promise<() => void> {
  const lockPath = memoryLockPath(root);
  const token = crypto.randomUUID();
  const timeoutMs = runtime.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = runtime.lockStaleMs ?? DEFAULT_LOCK_STALE_MS;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    let handle: number | undefined;
    try {
      handle = fs.openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        logMemoryWriteFailure(
          "local_lock_open",
          root,
          memoryDiagnosticCode(error),
        );
        throw new MemoryApplyError("write_failed", "memory_write_failed");
      }
      const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > staleMs) {
        try {
          fs.unlinkSync(lockPath);
        } catch (error) {
          /* another process may have reclaimed it first */
          logMemoryWriteFailure("local_lock_reclaim_unlink", root, memoryDiagnosticCode(error));
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new MemoryApplyError("write_failed", "memory_write_lock_timeout");
      }
      await delay(LOCK_POLL_INTERVAL_MS);
      continue;
    }

    try {
      fs.writeFileSync(handle, token, "utf8");
      fs.fsyncSync(handle);
    } catch (error) {
      try {
        fs.closeSync(handle);
      } catch (error) {
        /* the handle is already unusable */
        logMemoryWriteFailure("local_lock_handle_close", root, memoryDiagnosticCode(error));
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        /* best-effort lock cleanup */
        logMemoryWriteFailure("local_lock_abandon_unlink", root, memoryDiagnosticCode(error));
      }
      logMemoryWriteFailure(
        "local_lock_write",
        root,
        memoryDiagnosticCode(error),
      );
      throw new MemoryApplyError("write_failed", "memory_write_failed");
    }

    return () => {
      try {
        fs.closeSync(handle);
      } catch (error) {
        /* already closed */
        logMemoryWriteFailure("local_lock_release_close", root, memoryDiagnosticCode(error));
      }
      try {
        // Never delete a lock another process owns after a stale takeover.
        if (fs.readFileSync(lockPath, "utf8") === token) fs.unlinkSync(lockPath);
      } catch (error) {
        /* the lock may already be gone */
        logMemoryWriteFailure("local_lock_release_unlink", root, memoryDiagnosticCode(error));
      }
    };
  }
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
    // A root that cannot be canonicalized is surfaced as `path_unverified`.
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

/**
 * Replace PROJECT_MEMORY.md only after re-confirming, immediately before the
 * rename, that the workspace root still resolves inside its registered scope
 * and the target still has the reviewed baseline hash. The target is checked
 * with lstat again so a symlink swapped in during the write is refused.
 */
function writeLocalAtomic(
  scope: MemoryApplyScope,
  root: string,
  content: string,
  baselineHash: string,
): void {
  const confirmedRoot = canonicalWorkspaceRoot(scope);
  if (confirmedRoot !== root) {
    throw new MemoryApplyError(
      "workspace_changed",
      "workspace root changed while the memory write was pending",
    );
  }
  const observed = readLocalCurrent(confirmedRoot);
  if (observed.hash !== baselineHash) {
    throw new MemoryApplyError(
      "baseline_mismatch",
      "PROJECT_MEMORY.md changed since the diff was proposed",
      observed.hash,
    );
  }

  const target = targetPathOf(confirmedRoot);
  const temporary = path.join(
    confirmedRoot,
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
    // Compare-and-swap again after the temporary file exists: an external
    // writer may have changed the target while we were writing it.
    const finalCheck = readLocalCurrent(confirmedRoot);
    if (finalCheck.hash !== baselineHash) {
      throw new MemoryApplyError(
        "baseline_mismatch",
        "PROJECT_MEMORY.md changed since the diff was proposed",
        finalCheck.hash,
      );
    }
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch (cleanupError) {
      /* the temporary file may already have been renamed */
      logMemoryWriteFailure(
        "local_tmp_cleanup",
        confirmedRoot,
        memoryDiagnosticCode(cleanupError),
      );
    }
    if (error instanceof MemoryApplyError) throw error;
    logMemoryWriteFailure(
      "local_rename",
      confirmedRoot,
      memoryDiagnosticCode(error),
    );
    throw new MemoryApplyError(
      "write_failed",
      "memory_write_failed",
    );
  }
}

const SSH_MEMORY_APPLY_SCRIPT = `
set -e
root=$1
registered=$2
rel=$3
baseline=$4
proposed=$5
payload=$6
case "$rel" in
  ""|*/*) exit 3 ;;
esac
if [ ! -d "$root" ]; then
  exit 3
fi
# Resolve the registered root with cd -P. A root that is now a symlink to
# somewhere else must not become the write target just because it exists.
real=$(cd -P "$root" 2>/dev/null && pwd -P) || exit 3
if [ "$real" != "$registered" ]; then
  printf '@@MEMORYAPPLY:outside:%s\\n' "$real"
  exit 12
fi
cd -P "$real" || exit 3
if [ -L "$rel" ]; then
  exit 4
fi
if [ -e "$rel" ] && { [ ! -f "$rel" ] || [ ! -r "$rel" ]; }; then
  exit 5
fi
tmp=
lock_owned=0
lock="$real/.$rel.apply.lock"
cleanup_apply() {
  if [ -n "$tmp" ]; then
    rm -f -- "$tmp" 2>/dev/null || true
  fi
  if [ "$lock_owned" = 1 ]; then
    rm -rf -- "$lock" 2>/dev/null || true
  fi
}
trap cleanup_apply EXIT HUP INT TERM
# Serialize across Gateway processes with an O_EXCL-style lock directory. The
# owner PID lets a later process reclaim a lock abandoned by a dead writer.
tries=0
while ! mkdir -- "$lock" 2>/dev/null; do
  if [ ! -d "$lock" ]; then
    rm -f -- "$lock" 2>/dev/null || true
  else
    owner=
    if [ -r "$lock/pid" ]; then
      owner=$(cat -- "$lock/pid" 2>/dev/null || true)
    fi
    case "$owner" in
      ""|*[!0-9]*)
        now=$(date +%s 2>/dev/null || echo 0)
        mtime=$(stat -c %Y -- "$lock" 2>/dev/null || echo 0)
        if [ "$now" -gt 0 ] && [ "$mtime" -gt 0 ] && [ $((now - mtime)) -gt 30 ]; then
          rm -rf -- "$lock" 2>/dev/null || true
        fi
        ;;
      *)
        if [ ! -d "/proc/$owner" ]; then
          rm -rf -- "$lock" 2>/dev/null || true
        fi
        ;;
    esac
  fi
  tries=$((tries + 1))
  if [ "$tries" -ge 200 ]; then
    exit 13
  fi
  sleep 0.05
done
lock_owned=1
printf '%s\\n' "$$" > "$lock/pid" || exit 13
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
printf '%s' "$payload" | base64 -d > "$tmp" || exit 8
new=$(hash_file "$tmp")
if [ "$new" != "$proposed" ]; then
  exit 9
fi
# Compare-and-swap immediately before mv: a concurrent writer may have
# changed the target while the temporary file was being prepared.
if [ -e "$rel" ]; then
  confirmed=$(hash_file "$rel")
else
  confirmed=missing
fi
if [ "$confirmed" != "$baseline" ]; then
  printf '@@MEMORYAPPLY:mismatch:%s\\n' "$confirmed"
  exit 6
fi
mv -f "$tmp" "$rel" || exit 10
tmp=
trap - EXIT HUP INT TERM
rm -rf -- "$lock" 2>/dev/null || true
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
  let registeredRoot: string;
  try {
    registeredRoot = normalizeHostAbsolutePath(scope.root, scope.semantics);
  } catch {
    // Normalization failure is surfaced as `path_unverified`; no raw path is logged.
    throw new MemoryApplyError(
      "path_unverified",
      "workspace root cannot be normalized for this host",
    );
  }
  const result = await run(
    config,
    [
      "sh",
      "-c",
      SSH_MEMORY_APPLY_SCRIPT,
      "sh",
      scope.root,
      registeredRoot,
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
  if (result.code === 12) {
    throw new MemoryApplyError(
      "path_outside_scope",
      "workspace root resolves outside the registered scope on this host",
    );
  }
  if (result.code === 13) {
    throw new MemoryApplyError("write_failed", "memory_write_lock_timeout");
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
      const releaseFile = await acquireLocalWriteLock(root, runtime);
      try {
        current = readLocalCurrent(root);
        if (current.hash !== request.baselineHash) {
          throw new MemoryApplyError(
            "baseline_mismatch",
            "PROJECT_MEMORY.md changed since the diff was proposed",
            current.hash,
          );
        }
        options.revalidate?.();
        writeLocalAtomic(scope, root, request.content, request.baselineHash);
      } finally {
        releaseFile();
      }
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
