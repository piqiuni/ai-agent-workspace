import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MISSING_MEMORY_HASH, memoryBufferHash } from "../memoryScope.js";
import {
  USER_MEMORY_HISTORY_DIRNAME,
  USER_MEMORY_INDEX_FILENAME,
  USER_MEMORY_INDEX_LIMITS,
  USER_MEMORY_INDEX_ROOT,
  type UserMemoryIndexFileState,
} from "./userMemoryIndexTypes.js";

/**
 * Stable, non-reversible namespace for one Gateway user. Hashing the raw user id
 * keeps the directory name safe even if an upstream id is not a filename-safe
 * value, and a different user can never address this directory.
 */
export function userMemoryScopeId(userId: string): string {
  return crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
}

export function userMemoryIndexRelativePath(userId: string): string {
  return `${USER_MEMORY_INDEX_ROOT}/${userMemoryScopeId(userId)}/${USER_MEMORY_INDEX_FILENAME}`;
}

export function userMemoryIndexDirectory(dataDir: string, userId: string): string {
  return path.join(
    path.resolve(dataDir),
    "memory",
    "users",
    userMemoryScopeId(userId),
  );
}

export function userMemoryIndexPath(dataDir: string, userId: string): string {
  return path.join(userMemoryIndexDirectory(dataDir, userId), USER_MEMORY_INDEX_FILENAME);
}

export function inspectDirectorySafety(dataDir: string, userId: string): "missing" | "safe" | "unsafe" {
  const root = path.resolve(dataDir);
  const scopeId = userMemoryScopeId(userId);
  const components = [
    path.join(root, "memory"),
    path.join(root, "memory", "users"),
    path.join(root, "memory", "users", scopeId),
  ];
  for (const component of components) {
    const lstat = fs.lstatSync(component, { throwIfNoEntry: false });
    if (!lstat) return "missing";
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) return "unsafe";
  }
  try {
    const rootReal = fs.realpathSync(root);
    const memoryReal = fs.realpathSync(components[0]!);
    const usersReal = fs.realpathSync(components[1]!);
    const scopeReal = fs.realpathSync(components[2]!);
    if (
      memoryReal !== path.join(rootReal, "memory") ||
      usersReal !== path.join(memoryReal, "users") ||
      scopeReal !== path.join(usersReal, scopeId)
    ) {
      return "unsafe";
    }
  } catch {
    return "unsafe";
  }
  return "safe";
}

/** Read-only inspection for GET and diff-intent; never creates the directory. */
export function inspectUserMemoryIndex(dataDir: string, userId: string): UserMemoryIndexFileState {
  const safety = inspectDirectorySafety(dataDir, userId);
  if (safety === "unsafe") {
    return {
      relativePath: userMemoryIndexRelativePath(userId),
      present: false,
      state: "unsafe",
      hash: "unavailable",
      bytes: null,
    };
  }
  const target = userMemoryIndexPath(dataDir, userId);
  const lstat = fs.lstatSync(target, { throwIfNoEntry: false });
  let state: UserMemoryIndexFileState["state"] = "missing";
  let present = false;
  let hash = MISSING_MEMORY_HASH;
  let bytes: number | null = null;
  if (lstat) {
    if (lstat.isSymbolicLink()) {
      state = "symlink";
      hash = "unavailable";
    } else if (!lstat.isFile()) {
      state = "not_file";
      hash = "unavailable";
    } else if (lstat.size > USER_MEMORY_INDEX_LIMITS.maxBytes) {
      state = "too_large";
      bytes = lstat.size;
      hash = "unavailable";
    } else {
      try {
        const data = fs.readFileSync(target);
        state = "present";
        present = true;
        hash = memoryBufferHash(data);
        bytes = data.byteLength;
      } catch {
        state = "unreadable";
        hash = "unavailable";
      }
    }
  }
  return {
    relativePath: userMemoryIndexRelativePath(userId),
    present,
    state,
    hash,
    bytes,
  };
}

export function userMemoryHistoryDirectory(dataDir: string, userId: string): string {
  return path.join(userMemoryIndexDirectory(dataDir, userId), USER_MEMORY_HISTORY_DIRNAME);
}

export function inspectHistoryDirectorySafety(scopeDir: string): "missing" | "safe" | "unsafe" {
  const history = path.join(scopeDir, USER_MEMORY_HISTORY_DIRNAME);
  const lstat = fs.lstatSync(history, { throwIfNoEntry: false });
  if (!lstat) return "missing";
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) return "unsafe";
  try {
    const scopeReal = fs.realpathSync(scopeDir);
    const historyReal = fs.realpathSync(history);
    if (historyReal !== path.join(scopeReal, USER_MEMORY_HISTORY_DIRNAME)) {
      return "unsafe";
    }
  } catch {
    return "unsafe";
  }
  return "safe";
}
