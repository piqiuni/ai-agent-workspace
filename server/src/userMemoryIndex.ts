/**
 * User-level MEMORY.md index.
 *
 * The document is an index, never a copy: it references PROJECT_MEMORY.md
 * entries by Workspace, Host and entry id, without carrying their body text.
 * Reads are limited to the caller's enabled Hosts with currently verified
 * Workspace mappings. Writes go to a single Gateway-owned file under
 * CODEX_HUB_DATA, never to a workspace checkout and never to a user home.
 */

export {
  USER_MEMORY_HISTORY_DIRNAME,
  USER_MEMORY_HISTORY_LIMIT,
  USER_MEMORY_INDEX_FILENAME,
  USER_MEMORY_INDEX_LIMITS,
  USER_MEMORY_INDEX_ROOT,
  UserMemoryIndexError,
  type UserMemoryIndexApplyInput,
  type UserMemoryIndexApplyReceipt,
  type UserMemoryIndexEntryReference,
  type UserMemoryIndexErrorCode,
  type UserMemoryIndexExcludedWorkspace,
  type UserMemoryIndexFileState,
  type UserMemoryIndexHistoryResponse,
  type UserMemoryIndexHistorySnapshot,
  type UserMemoryIndexPreview,
  type UserMemoryIndexRollbackInput,
  type UserMemoryIndexRollbackReceipt,
  type UserMemoryIndexRuntime,
  type UserMemoryIndexWorkspaceReference,
} from "./memory/userMemoryIndexTypes.js";

export {
  inspectUserMemoryIndex,
  userMemoryHistoryDirectory,
  userMemoryIndexDirectory,
  userMemoryIndexPath,
  userMemoryIndexRelativePath,
  userMemoryScopeId,
} from "./memory/userMemoryIndexPaths.js";

export { buildUserMemoryIndex } from "./memory/userMemoryIndexProjection.js";

export { applyUserMemoryIndex } from "./memory/userMemoryIndexApply.js";

export {
  listUserMemoryIndexHistory,
  rollbackUserMemoryIndex,
} from "./memory/userMemoryIndexHistory.js";
