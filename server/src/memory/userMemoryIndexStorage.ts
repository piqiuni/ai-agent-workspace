import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MISSING_MEMORY_HASH, memoryBufferHash } from "../memoryScope.js";
import {
  USER_MEMORY_HISTORY_DIRNAME,
  USER_MEMORY_HISTORY_LIMIT,
  USER_MEMORY_INDEX_FILENAME,
  USER_MEMORY_INDEX_LIMITS,
  UserMemoryIndexError,
  type UserMemoryIndexHistorySnapshot,
  type UserMemoryIndexRuntime,
} from "./userMemoryIndexTypes.js";
import { inspectHistoryDirectorySafety, userMemoryScopeId } from "./userMemoryIndexPaths.js";
import { textCompare } from "./userMemoryIndexProjection.js";

export interface CurrentDocument {
  present: boolean;
  hash: string;
  bytes: number | null;
  data: Buffer | null;
}

const SNAPSHOT_ID_PATTERN = /^v1-([a-f0-9]{16})-(\d{13})\.md$/;

const writeTails = new Map<string, Promise<void>>();
const DEFAULT_LOCK_TIMEOUT_MS = 5_000;
const DEFAULT_LOCK_STALE_MS = 60_000;
const LOCK_POLL_INTERVAL_MS = 25;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function diagnosticCode(error: unknown): string {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") return String(code).slice(0, 40);
    const name = (error as { name?: unknown }).name;
    if (typeof name === "string" && name) return name.slice(0, 40);
  }
  return typeof error === "string" ? error.slice(0, 40) : "unknown";
}

export function logUserMemoryWriteFailure(operation: string, reason: string): void {
  try {
    process.stderr.write(`[user-memory-index] ${JSON.stringify({ operation, reason })}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

export async function acquireInProcessLock(key: string): Promise<() => void> {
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
 * Cross-process exclusion with an O_EXCL lock file. The owner token prevents a
 * process from deleting a lock that a stale takeover handed to another writer.
 */
export async function acquireFileLock(
  directory: string,
  runtime: UserMemoryIndexRuntime,
): Promise<() => void> {
  const lockPath = path.join(directory, `.${USER_MEMORY_INDEX_FILENAME}.apply.lock`);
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
        logUserMemoryWriteFailure("lock_open", diagnosticCode(error));
        throw new UserMemoryIndexError("write_failed", "memory_index_write_failed");
      }
      const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > staleMs) {
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkError) {
          logUserMemoryWriteFailure("lock_reclaim_unlink", diagnosticCode(unlinkError));
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new UserMemoryIndexError("write_failed", "memory_index_write_lock_timeout");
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
      } catch {
        /* already unusable */
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkError) {
        logUserMemoryWriteFailure("lock_abandon_unlink", diagnosticCode(unlinkError));
      }
      logUserMemoryWriteFailure("lock_write", diagnosticCode(error));
      throw new UserMemoryIndexError("write_failed", "memory_index_write_failed");
    }

    return () => {
      try {
        fs.closeSync(handle);
      } catch (error) {
        logUserMemoryWriteFailure("lock_release_close", diagnosticCode(error));
      }
      try {
        if (fs.readFileSync(lockPath, "utf8") === token) fs.unlinkSync(lockPath);
      } catch (error) {
        logUserMemoryWriteFailure("lock_release_unlink", diagnosticCode(error));
      }
    };
  }
}

/**
 * Create and resolve CODEX_HUB_DATA/memory/users/<scope> without following a
 * symlinked component. Every level is checked with lstat before use, then the
 * resolved real paths must still be exactly inside CODEX_HUB_DATA. A legacy
 * global memory/MEMORY.md is not consulted at all.
 */
export function ensureUserMemoryDirectory(dataDir: string, userId: string): string {
  const root = path.resolve(dataDir);
  const scopeId = userMemoryScopeId(userId);
  const components = ["memory", "users", scopeId];
  let current = root;
  for (const component of components) {
    current = path.join(current, component);
    const existing = fs.lstatSync(current, { throwIfNoEntry: false });
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new UserMemoryIndexError(
          "path_unsafe",
          "per-user memory directory must be a real directory inside CODEX_HUB_DATA",
        );
      }
    } else {
      try {
        fs.mkdirSync(current, { mode: 0o700 });
      } catch (error) {
        logUserMemoryWriteFailure("mkdir", diagnosticCode(error));
        throw new UserMemoryIndexError("write_failed", "memory_index_write_failed");
      }
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(current, 0o700);
      } catch (error) {
        logUserMemoryWriteFailure("chmod", diagnosticCode(error));
        throw new UserMemoryIndexError(
          "path_unsafe",
          "per-user memory directory cannot be restricted to 0700",
        );
      }
    }
  }

  try {
    const rootReal = fs.realpathSync(root);
    const memoryReal = fs.realpathSync(path.join(root, "memory"));
    const usersReal = fs.realpathSync(path.join(root, "memory", "users"));
    const scopeReal = fs.realpathSync(current);
    if (
      memoryReal !== path.join(rootReal, "memory") ||
      usersReal !== path.join(memoryReal, "users") ||
      scopeReal !== path.join(usersReal, scopeId)
    ) {
      throw new UserMemoryIndexError(
        "path_unsafe",
        "per-user memory directory resolves outside CODEX_HUB_DATA",
      );
    }
    return scopeReal;
  } catch (error) {
    if (error instanceof UserMemoryIndexError) throw error;
    throw new UserMemoryIndexError("write_failed", "memory_index_write_failed");
  }
}

export function readTarget(target: string): CurrentDocument {
  const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!lstat) {
    return { present: false, hash: MISSING_MEMORY_HASH, bytes: null, data: null };
  }
  if (lstat.isSymbolicLink()) {
    throw new UserMemoryIndexError(
      "target_symlink",
      "MEMORY.md must not be a symbolic link",
    );
  }
  if (!lstat.isFile()) {
    throw new UserMemoryIndexError("target_not_file", "MEMORY.md is not a file");
  }
  if (lstat.size > USER_MEMORY_INDEX_LIMITS.maxBytes) {
    throw new UserMemoryIndexError(
      "target_too_large",
      `existing MEMORY.md exceeds ${USER_MEMORY_INDEX_LIMITS.maxBytes} bytes`,
    );
  }
  const data = fs.readFileSync(target);
  return {
    present: true,
    hash: memoryBufferHash(data),
    bytes: data.byteLength,
    data,
  };
}

export function writeAtomicFile(target: string, content: string | Buffer): void {
  const directory = path.dirname(target);
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${crypto.randomUUID()}.tmp`,
  );
  try {
    const handle = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(handle, content);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, target);
    try {
      const directoryHandle = fs.openSync(directory, "r");
      try {
        fs.fsyncSync(directoryHandle);
      } finally {
        fs.closeSync(directoryHandle);
      }
    } catch {
      /* directory fsync is best-effort and unsupported on some Windows volumes */
    }
  } catch (error) {
    try {
      fs.rmSync(temporary, { force: true });
    } catch (cleanupError) {
      logUserMemoryWriteFailure("tmp_cleanup", diagnosticCode(cleanupError));
    }
    logUserMemoryWriteFailure("atomic_write", diagnosticCode(error));
    throw new UserMemoryIndexError("write_failed", "memory_index_write_failed");
  }
}

export function assertBaselineHash(value: string): void {
  if (value === MISSING_MEMORY_HASH || /^[a-f0-9]{64}$/.test(value)) return;
  throw new UserMemoryIndexError(
    "invalid_baseline",
    'baselineHash must be the diff-intent baseline hash or "missing"',
  );
}

function snapshotIdFor(hash: string, replacedAt: number): string {
  return `v1-${hash.slice(0, 16)}-${String(replacedAt).padStart(13, "0")}.md`;
}

export function parseSnapshotId(
  id: string,
): { hashPrefix: string; replacedAt: number } | null {
  const match = SNAPSHOT_ID_PATTERN.exec(id);
  if (!match) return null;
  const replacedAt = Number(match[2]);
  if (!Number.isSafeInteger(replacedAt) || replacedAt <= 0) return null;
  return { hashPrefix: match[1]!, replacedAt };
}

/**
 * Create the snapshot directory beside MEMORY.md. Snapshots never leave this
 * user's scope, and the resolved path must stay a real directory inside it.
 */
export function ensureHistoryDirectory(scopeDir: string): string {
  const history = path.join(scopeDir, USER_MEMORY_HISTORY_DIRNAME);
  const existing = fs.lstatSync(history, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new UserMemoryIndexError(
        "path_unsafe",
        "user memory history must be a real directory inside the user scope",
      );
    }
  } else {
    try {
      fs.mkdirSync(history, { mode: 0o700 });
    } catch (error) {
      logUserMemoryWriteFailure("history_mkdir", diagnosticCode(error));
      throw new UserMemoryIndexError("write_failed", "memory_index_write_failed");
    }
  }
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(history, 0o700);
    } catch (error) {
      logUserMemoryWriteFailure("history_chmod", diagnosticCode(error));
      throw new UserMemoryIndexError(
        "path_unsafe",
        "user memory history cannot be restricted to 0700",
      );
    }
  }
  if (inspectHistoryDirectorySafety(scopeDir) !== "safe") {
    throw new UserMemoryIndexError(
      "path_unsafe",
      "user memory history resolves outside the user scope",
    );
  }
  return history;
}

interface SnapshotFile {
  id: string;
  replacedAt: number;
  hashPrefix: string;
}

export function snapshotFiles(historyDir: string): SnapshotFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(historyDir);
  } catch {
    return [];
  }
  const files: SnapshotFile[] = [];
  for (const name of names) {
    const parsed = parseSnapshotId(name);
    if (!parsed) continue;
    const lstat = fs.lstatSync(path.join(historyDir, name), { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) continue;
    files.push({
      id: name,
      replacedAt: parsed.replacedAt,
      hashPrefix: parsed.hashPrefix,
    });
  }
  files.sort(
    (left, right) =>
      left.replacedAt - right.replacedAt || textCompare(left.id, right.id),
  );
  return files;
}

/**
 * Archive one immutable snapshot of previously replaced content. The file name
 * carries a hash prefix and millisecond timestamp, so listing never needs to
 * consult anything outside this directory.
 */
export function archiveSnapshot(
  historyDir: string,
  data: Buffer,
  hash: string,
  replacedAt: number,
): UserMemoryIndexHistorySnapshot {
  const existing = snapshotFiles(historyDir);
  const maxExisting = existing.length > 0 ? existing[existing.length - 1]!.replacedAt : 0;
  let timestamp = Math.max(replacedAt, maxExisting + 1);
  let id = snapshotIdFor(hash, timestamp);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!fs.lstatSync(path.join(historyDir, id), { throwIfNoEntry: false })) break;
    timestamp += 1;
    id = snapshotIdFor(hash, timestamp);
  }
  writeAtomicFile(path.join(historyDir, id), data);
  return {
    id,
    hash,
    bytes: data.byteLength,
    replacedAt: timestamp,
    current: false,
  };
}

/** Keep only the newest bounded snapshots; pruning is best-effort after a write. */
export function pruneHistory(historyDir: string): number {
  const files = snapshotFiles(historyDir);
  const excess = files.length - USER_MEMORY_HISTORY_LIMIT;
  for (let index = 0; index < excess; index += 1) {
    const file = files[index]!;
    try {
      fs.unlinkSync(path.join(historyDir, file.id));
    } catch (error) {
      logUserMemoryWriteFailure("history_prune", diagnosticCode(error));
    }
  }
  return Math.min(files.length, USER_MEMORY_HISTORY_LIMIT);
}

export function historySnapshotCount(scopeDir: string): number {
  if (inspectHistoryDirectorySafety(scopeDir) !== "safe") return 0;
  return snapshotFiles(path.join(scopeDir, USER_MEMORY_HISTORY_DIRNAME)).length;
}
