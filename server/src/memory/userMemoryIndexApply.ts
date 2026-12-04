import path from "node:path";
import { memoryContentHash } from "../memoryScope.js";
import {
  USER_MEMORY_INDEX_FILENAME,
  USER_MEMORY_INDEX_LIMITS,
  UserMemoryIndexError,
  type UserMemoryIndexApplyInput,
  type UserMemoryIndexApplyReceipt,
  type UserMemoryIndexRuntime,
} from "./userMemoryIndexTypes.js";
import { userMemoryIndexRelativePath } from "./userMemoryIndexPaths.js";
import { lineCount } from "./userMemoryIndexProjection.js";
import {
  acquireFileLock,
  acquireInProcessLock,
  archiveSnapshot,
  assertBaselineHash,
  ensureHistoryDirectory,
  ensureUserMemoryDirectory,
  historySnapshotCount,
  pruneHistory,
  readTarget,
  writeAtomicFile,
} from "./userMemoryIndexStorage.js";

/**
 * Replace the caller's own CODEX_HUB_DATA/memory/users/<scope>/MEMORY.md under
 * an explicit confirmation and a per-user compare-and-swap baseline. The path is
 * derived from the authenticated user id, so another Gateway user cannot even
 * address this file.
 */
export async function applyUserMemoryIndex(
  input: UserMemoryIndexApplyInput,
  runtime: UserMemoryIndexRuntime = {},
): Promise<UserMemoryIndexApplyReceipt> {
  if (input.confirm !== true) {
    throw new UserMemoryIndexError(
      "confirm_required",
      "confirm must be true; the user memory index is never written automatically",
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
  if (typeof input.markdown !== "string" || input.markdown.includes("\0")) {
    throw new UserMemoryIndexError("invalid_request", "markdown must be a string without NUL");
  }
  if (Buffer.byteLength(input.markdown, "utf8") > USER_MEMORY_INDEX_LIMITS.maxBytes) {
    throw new UserMemoryIndexError(
      "document_too_large",
      `markdown must be at most ${USER_MEMORY_INDEX_LIMITS.maxBytes} bytes`,
    );
  }
  assertBaselineHash(input.baselineHash);
  if (
    input.expectedIndexHash !== undefined &&
    input.expectedIndexHash !== null &&
    input.expectedIndexHash !== memoryContentHash(input.markdown)
  ) {
    throw new UserMemoryIndexError(
      "index_changed",
      "the reviewed index no longer matches the current memory",
    );
  }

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
          "MEMORY.md changed since the index was previewed",
          current.hash,
        );
      }

      let archivedSnapshotId: string | null = null;
      if (current.present && current.data) {
        const history = ensureHistoryDirectory(directory);
        const archived = archiveSnapshot(
          history,
          current.data,
          current.hash,
          Date.now(),
        );
        archivedSnapshotId = archived.id;
        pruneHistory(history);
      }

      writeAtomicFile(target, input.markdown);

      const written = readTarget(target);
      const newHash = memoryContentHash(input.markdown);
      if (written.hash !== newHash) {
        throw new UserMemoryIndexError(
          "write_failed",
          "MEMORY.md did not match the reviewed index after the atomic rename",
        );
      }

      return {
        version: "user-memory-index-apply-v1",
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
          previouslyPresent: current.present,
          oldHash: current.present ? current.hash : null,
          newHash,
          oldBytes: current.bytes,
          newBytes: Buffer.byteLength(input.markdown, "utf8"),
          entryCount: input.entryCount ?? 0,
          lineCount: lineCount(input.markdown),
          replacedAt: Date.now(),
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
