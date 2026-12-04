import { MAX_MEMORY_DOCUMENT_BYTES } from "../memoryRead.js";
import {
  type MemoryIndexQuery,
  type MemoryIndexResponse,
  type MemoryIndexSourceProjection,
} from "../memoryIndex.js";

export const USER_MEMORY_INDEX_FILENAME = "MEMORY.md";
export const USER_MEMORY_INDEX_ROOT = "memory/users";

export const USER_MEMORY_INDEX_LIMITS = {
  maxBytes: MAX_MEMORY_DOCUMENT_BYTES,
  maxLines: 200,
} as const;

export const USER_MEMORY_HISTORY_DIRNAME = "history";
export const USER_MEMORY_HISTORY_LIMIT = 10;

export type UserMemoryIndexErrorCode =
  | "confirm_required"
  | "invalid_request"
  | "invalid_baseline"
  | "invalid_snapshot"
  | "document_too_large"
  | "baseline_mismatch"
  | "index_changed"
  | "path_unsafe"
  | "target_symlink"
  | "target_not_file"
  | "target_too_large"
  | "unknown_snapshot"
  | "snapshot_symlink"
  | "snapshot_too_large"
  | "snapshot_corrupt"
  | "write_failed";

const STATUS_BY_CODE: Record<UserMemoryIndexErrorCode, number> = {
  confirm_required: 400,
  invalid_request: 400,
  invalid_baseline: 400,
  invalid_snapshot: 400,
  document_too_large: 400,
  baseline_mismatch: 409,
  index_changed: 409,
  path_unsafe: 409,
  target_symlink: 409,
  target_not_file: 409,
  target_too_large: 409,
  unknown_snapshot: 404,
  snapshot_symlink: 409,
  snapshot_too_large: 409,
  snapshot_corrupt: 409,
  write_failed: 502,
};

export class UserMemoryIndexError extends Error {
  readonly code: UserMemoryIndexErrorCode;
  readonly status: number;
  readonly currentHash?: string | null;

  constructor(code: UserMemoryIndexErrorCode, message: string, currentHash?: string | null) {
    super(message);
    this.name = "UserMemoryIndexError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.currentHash = currentHash;
  }
}

export interface UserMemoryIndexEntryReference {
  id: string;
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  hostId: string;
  hostName: string;
  workspaceCwd: string;
  branch: string | null;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: "active" | "stale";
  staleReason: string | null;
  line: number;
  reference: string;
}

export interface UserMemoryIndexWorkspaceReference {
  workspaceId: string;
  projectId: string | null;
  projectName: string | null;
  hostId: string;
  hostName: string;
  hostKind: string | null;
  workspaceCwd: string;
  branch: string | null;
  status: MemoryIndexSourceProjection["status"];
  entryCount: number;
}

export interface UserMemoryIndexExcludedWorkspace {
  workspaceId: string;
  hostId: string;
  status: MemoryIndexSourceProjection["status"];
  skipReason: string | null;
}

export interface UserMemoryIndexPreview {
  version: "user-memory-index-v1";
  generatedFrom: {
    source: "memory-cross-project-index-v1";
    computedAt: number;
    query: MemoryIndexQuery;
    workspaces: UserMemoryIndexWorkspaceReference[];
    excluded: UserMemoryIndexExcludedWorkspace[];
    totals: MemoryIndexResponse["totals"];
  };
  entries: UserMemoryIndexEntryReference[];
  markdown: string;
  hash: string;
  stats: {
    bytes: number;
    lines: number;
    entries: number;
    totalEntries: number;
    omittedEntries: number;
    workspaces: number;
    totalWorkspaces: number;
    truncated: boolean;
  };
  limits: { maxBytes: number; maxLines: number };
  boundaries: {
    userOnly: true;
    enabledHostsOnly: true;
    verifiedWorkspacesOnly: true;
    userHomeReads: false;
    arbitraryDirectoryTraversal: false;
    projectCheckoutWrites: false;
    documentBodyCopied: false;
    providerCalls: false;
  };
}

export interface UserMemoryIndexFileState {
  relativePath: string;
  present: boolean;
  state:
    | "missing"
    | "present"
    | "symlink"
    | "not_file"
    | "too_large"
    | "unreadable"
    | "unsafe";
  hash: string;
  bytes: number | null;
}

export interface UserMemoryIndexApplyReceipt {
  version: "user-memory-index-apply-v1";
  document: {
    kind: "user_memory_index";
    relativePath: string;
    scope: "user";
    authority: "index";
  };
  applied: true;
  confirmation: "explicit_user_confirmation";
  writeAuthority: "confirmed_user";
  automaticWrite: false;
  audit: {
    previouslyPresent: boolean;
    oldHash: string | null;
    newHash: string;
    oldBytes: number | null;
    newBytes: number;
    entryCount: number;
    lineCount: number;
    replacedAt: number;
    archivedSnapshotId: string | null;
    historyCount: number;
  };
}

export interface UserMemoryIndexHistorySnapshot {
  id: string;
  hash: string;
  bytes: number;
  replacedAt: number;
  current: boolean;
}

export interface UserMemoryIndexHistoryResponse {
  version: "user-memory-index-history-v1";
  readOnly: true;
  writeAuthority: "none";
  automaticWrite: false;
  current: {
    present: boolean;
    state: UserMemoryIndexFileState["state"];
    hash: string;
    bytes: number | null;
  };
  snapshots: UserMemoryIndexHistorySnapshot[];
  limit: number;
  boundaries: {
    userOnly: true;
    bodiesExposed: false;
    absolutePathsExposed: false;
    arbitraryDirectoryTraversal: false;
  };
}

export interface UserMemoryIndexRollbackInput {
  dataDir: string;
  userId: string;
  confirm: boolean;
  snapshotId: string;
  /** Compare-and-swap guard: the current MEMORY.md hash the user reviewed. */
  baselineHash: string;
}

export interface UserMemoryIndexRollbackReceipt {
  version: "user-memory-index-rollback-v1";
  document: {
    kind: "user_memory_index";
    relativePath: string;
    scope: "user";
    authority: "index";
  };
  applied: true;
  confirmation: "explicit_user_confirmation";
  writeAuthority: "confirmed_user";
  automaticWrite: false;
  audit: {
    beforeHash: string;
    restoredHash: string;
    snapshotId: string;
    beforeBytes: number | null;
    restoredBytes: number;
    replacedAt: number;
    archivedSnapshotId: string | null;
    historyCount: number;
  };
}

export interface UserMemoryIndexRuntime {
  /** Bounded wait for the cross-process apply lock (default 5s). */
  lockTimeoutMs?: number;
  /** Age after which an abandoned apply lock may be reclaimed (default 60s). */
  lockStaleMs?: number;
}

export interface UserMemoryIndexApplyInput {
  dataDir: string;
  userId: string;
  confirm: boolean;
  baselineHash: string;
  markdown: string;
  /** Optional drift guard: the reviewed preview hash from diff-intent. */
  expectedIndexHash?: string | null;
  entryCount?: number;
}
