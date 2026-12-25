import fs from "node:fs";
import path from "node:path";
import { MISSING_MEMORY_HASH, memoryBufferHash } from "../memoryScope.js";
import {
  USER_MEMORY_HISTORY_DIRNAME,
  USER_MEMORY_HISTORY_LIMIT,
  USER_MEMORY_INDEX_FILENAME,
  USER_MEMORY_INDEX_LIMITS,
  UserMemoryIndexError,
  type UserMemoryIndexHistoryResponse,
  type UserMemoryIndexHistorySnapshot,
  type UserMemoryIndexRollbackInput,
  type UserMemoryIndexRollbackReceipt,
  type UserMemoryIndexRuntime,
} from "./userMemoryIndexTypes.js";
import {
  inspectDirectorySafety,
  inspectHistoryDirectorySafety,
  inspectUserMemoryIndex,
  userMemoryIndexDirectory,
  userMemoryIndexRelativePath,
} from "./userMemoryIndexPaths.js";
import {
  acquireFileLock,
  acquireInProcessLock,
  archiveSnapshot,
  assertBaselineHash,
  ensureHistoryDirectory,
  ensureUserMemoryDirectory,
  historySnapshotCount,
  parseSnapshotId,
  pruneHistory,
  readTarget,
  snapshotFiles,
  writeAtomicFile,
} from "./userMemoryIndexStorage.js";
import { textCompare } from "./userMemoryIndexProjection.js";

/**
 * Read-only snapshot descriptors. Bodies and absolute paths stay server-side;
 * only bounded metadata for the caller's own scope is exposed.
 */
export function listUserMemoryIndexHistory(
  dataDir: string,
  userId: string,
): UserMemoryIndexHistoryResponse {
  const safety = inspectDirectorySafety(dataDir, userId);
  if (safety === "unsafe") {
    throw new UserMemoryIndexError(
      "path_unsafe",
      "per-user memory directory must be a real directory inside CODEX_HUB_DATA",
    );
  }
  const current = inspectUserMemoryIndex(dataDir, userId);
  if (current.state === "unsafe") {
    throw new UserMemoryIndexError(
      "path_unsafe",
      "per-user memory directory must be a real directory inside CODEX_HUB_DATA",
    );
  }
  const response: UserMemoryIndexHistoryResponse = {
    version: "user-memory-index-history-v1",
    readOnly: true,
    writeAuthority: "none",
    automaticWrite: false,
    current: {
      present: current.present,
      state: current.state,
      hash: current.hash,
      bytes: current.bytes,
    },
    snapshots: [],
    limit: USER_MEMORY_HISTORY_LIMIT,
    boundaries: {
      userOnly: true,
      bodiesExposed: false,
      absolutePathsExposed: false,
      arbitraryDirectoryTraversal: false,
    },
  };
  if (safety === "missing") return response;

  const scopeDir = userMemoryIndexDirectory(dataDir, userId);
  const historySafety = inspectHistoryDirectorySafety(scopeDir);
  if (historySafety === "unsafe") {
    throw new UserMemoryIndexError(
      "path_unsafe",
      "user memory history must be a real directory inside the user scope",
    );
  }
  if (historySafety === "missing") return response;

  const history = path.join(scopeDir, USER_MEMORY_HISTORY_DIRNAME);
  const snapshots: UserMemoryIndexHistorySnapshot[] = [];
  for (const file of snapshotFiles(history)) {
    const target = path.join(history, file.id);
    const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) continue;
    if (lstat.size > USER_MEMORY_INDEX_LIMITS.maxBytes) continue;
    let data: Buffer;
    try {
      data = fs.readFileSync(target);
    } catch {
      continue;
    }
    const hash = memoryBufferHash(data);
    // A renamed or edited snapshot no longer matches the hash prefix in its
    // name. Hide it from rollback instead of trusting arbitrary directory
    // contents.
    if (!hash.startsWith(file.hashPrefix)) continue;
    snapshots.push({
      id: file.id,
      hash,
      bytes: data.byteLength,
      replacedAt: file.replacedAt,
      current: current.present && current.hash === hash,
    });
  }
  snapshots.sort(
    (left, right) =>
      right.replacedAt - left.replacedAt || textCompare(right.id, left.id),
  );
  response.snapshots = snapshots.slice(0, USER_MEMORY_HISTORY_LIMIT);
  return response;
}

/**
 * Replace the caller's MEMORY.md with a bounded snapshot from the caller's own
 * history directory. The current document is archived before the atomic rename,
 * so a restore is itself reversible. A strict snapshot id plus the reviewed
 * baseline hash keeps rollback from addressing an arbitrary path.
 */
export async function rollbackUserMemoryIndex(
  input: UserMemoryIndexRollbackInput,
  runtime: UserMemoryIndexRuntime = {},
): Promise<UserMemoryIndexRollbackReceipt> {
  if (input.confirm !== true) {
    throw new UserMemoryIndexError(
      "confirm_required",
      "confirm must be true; MEMORY.md is never rolled back automatically",
    );
  }
  if (
    typeof input.userId !== "string" ||
    input.userId.trim() === "" ||
    input.userId.length > 100 ||
    /[\u0000-\u001f]/.test(input.userId)
  ) {
    throw new UserMemoryIndexError("invalid_request", "userId is invalid");
  }
  const snapshot = parseSnapshotId(input.snapshotId);
  if (!snapshot) {
    throw new UserMemoryIndexError(
      "invalid_snapshot",
      "snapshotId must name a snapshot in this user's history",
    );
  }
  assertBaselineHash(input.baselineHash);

  const directory = ensureUserMemoryDirectory(input.dataDir, input.userId);
  const target = path.join(directory, USER_MEMORY_INDEX_FILENAME);
  const release = await acquireInProcessLock(`user-memory-index:${target}`);
  try {
    const releaseFile = await acquireFileLock(directory, runtime);
    try {
      const current = readTarget(target);
      if (current.hash !== input.baselineHash) {
        throw new UserMemoryIndexError(
          "baseline_mismatch",
          "MEMORY.md changed since rollback was reviewed",
          current.hash,
        );
      }

      const historySafety = inspectHistoryDirectorySafety(directory);
      if (historySafety === "unsafe") {
        throw new UserMemoryIndexError(
          "path_unsafe",
          "user memory history must be a real directory inside the user scope",
        );
      }
      if (historySafety === "missing") {
        throw new UserMemoryIndexError("unknown_snapshot", "snapshot not found");
      }

      const history = path.join(directory, USER_MEMORY_HISTORY_DIRNAME);
      const snapshotPath = path.join(history, input.snapshotId);
      const lstat = fs.lstatSync(snapshotPath, { throwIfNoEntry: false });
      if (!lstat) {
        throw new UserMemoryIndexError("unknown_snapshot", "snapshot not found");
      }
      if (lstat.isSymbolicLink()) {
        throw new UserMemoryIndexError(
          "snapshot_symlink",
          "history snapshots must not be symbolic links",
        );
      }
      if (!lstat.isFile()) {
        throw new UserMemoryIndexError("snapshot_corrupt", "snapshot is not a file");
      }
      if (lstat.size > USER_MEMORY_INDEX_LIMITS.maxBytes) {
        throw new UserMemoryIndexError(
          "snapshot_too_large",
          `snapshot exceeds ${USER_MEMORY_INDEX_LIMITS.maxBytes} bytes`,
        );
      }
      const data = fs.readFileSync(snapshotPath);
      const restoredHash = memoryBufferHash(data);
      if (!restoredHash.startsWith(snapshot.hashPrefix)) {
        throw new UserMemoryIndexError(
          "snapshot_corrupt",
          "snapshot content no longer matches its history id",
        );
      }

      let archivedSnapshotId: string | null = null;
      let archivedReplacedAt: number | null = null;
      if (current.present && current.data) {
        const archived = archiveSnapshot(history, current.data, current.hash, Date.now());
        archivedSnapshotId = archived.id;
        archivedReplacedAt = archived.replacedAt;
      }

      writeAtomicFile(target, data);
      const written = readTarget(target);
      if (written.hash !== restoredHash) {
        throw new UserMemoryIndexError(
          "write_failed",
          "MEMORY.md did not match the selected snapshot after the atomic rename",
        );
      }
      pruneHistory(history);

      return {
        version: "user-memory-index-rollback-v1",
        document: {
          kind: "user_memory_index",
          relativePath: userMemoryIndexRelativePath(input.userId),
          scope: "user",
          authority: "index",
        },
        applied: true,
        confirmation: "explicit_user_confirmation",
        writeAuthority: "confirmed_user",
        automaticWrite: false,
        audit: {
          beforeHash: current.present ? current.hash : MISSING_MEMORY_HASH,
          restoredHash,
          snapshotId: input.snapshotId,
          beforeBytes: current.bytes,
          restoredBytes: data.byteLength,
          replacedAt: archivedReplacedAt ?? Date.now(),
          archivedSnapshotId,
          historyCount: historySnapshotCount(directory),
        },
      };
    } finally {
      releaseFile();
    }
  } finally {
    release();
  }
}
