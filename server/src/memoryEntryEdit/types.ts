import type { HostPathSemantics } from "../contracts.js";
import type { MemoryReadRuntime } from "../memoryRead.js";
import type {
  MemoryDiff,
  MemoryEntry,
  MemoryEntryStatus,
} from "../memoryScope.js";
import type { MemoryApplyRuntime } from "../memoryWrite.js";

/**
 * Entry-scoped metadata edits for PROJECT_MEMORY.md.
 *
 * This adapter never accepts replacement Markdown from a caller. It resolves
 * one previously read entry by its stable id (and optional line anchor),
 * rewrites only that entry's `status` / `stale-reason` metadata, and then hands
 * the result to the existing hash-guarded whole-file writer. Entry bodies and
 * every other line are therefore preserved byte-for-byte.
 */

export const MEMORY_ENTRY_STALE_DOCUMENT = "PROJECT_MEMORY.md";
export const MAX_MEMORY_ENTRY_STALE_REASON_LENGTH = 500;

export type MemoryEntryEditErrorCode =
  | "invalid_entry_id"
  | "invalid_reason"
  | "entry_not_found"
  | "entry_malformed"
  | "entry_ambiguous"
  | "entry_anchor_mismatch"
  | "document_missing"
  | "document_symlink"
  | "document_not_file"
  | "document_escaped"
  | "document_truncated"
  | "document_unreadable"
  | "baseline_invalid"
  | "baseline_mismatch"
  | "intent_mismatch"
  | "confirmation_required";

const STATUS_BY_CODE: Record<MemoryEntryEditErrorCode, number> = {
  invalid_entry_id: 400,
  invalid_reason: 400,
  entry_not_found: 404,
  entry_malformed: 409,
  entry_ambiguous: 409,
  entry_anchor_mismatch: 409,
  document_missing: 409,
  document_symlink: 409,
  document_not_file: 409,
  document_escaped: 403,
  document_truncated: 409,
  document_unreadable: 409,
  baseline_invalid: 400,
  baseline_mismatch: 409,
  intent_mismatch: 409,
  confirmation_required: 400,
};

export class MemoryEntryEditError extends Error {
  readonly code: MemoryEntryEditErrorCode;
  readonly status: number;
  readonly currentHash?: string | null;

  constructor(
    code: MemoryEntryEditErrorCode,
    message: string,
    currentHash?: string | null,
  ) {
    super(message);
    this.name = "MemoryEntryEditError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.currentHash = currentHash;
  }
}

export interface MemoryEntryStaleScope {
  workspaceId: string;
  projectId?: string | null;
  hostId?: string;
  root: string;
  semantics: HostPathSemantics;
}

export interface MemoryEntryStaleRuntime extends MemoryApplyRuntime, MemoryReadRuntime {}

export interface MemoryEntryStaleTarget {
  entryId: string;
  reason?: string;
  /** Optional deterministic line anchor from the read that produced entryId. */
  line?: number;
}

export interface MemoryEntryStaleChange {
  kind: "added" | "removed" | "replaced";
  line: number | null;
  before: string | null;
  after: string | null;
}

export interface MemoryEntryStalePatch {
  entryId: string;
  title: string;
  line: number;
  operation: "mark_stale";
  previousStatus: MemoryEntryStatus;
  status: "stale";
  previousStaleReason: string | null;
  staleReason: string | null;
  changed: boolean;
  changes: MemoryEntryStaleChange[];
}

export interface MemoryEntryStaleIntent {
  revision: "memory-entry-stale-intent-v1";
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: "project_memory";
    relativePath: "PROJECT_MEMORY.md";
    scope: "workspace";
  };
  entry: {
    id: string;
    title: string;
    line: number;
    status: MemoryEntryStatus;
    staleReason: string | null;
  };
  targetEntryId: string;
  patch: MemoryEntryStalePatch;
  baseline: {
    state: "present";
    hash: string;
    bytes: number;
  };
  baselineHash: string;
  baselineBytes: number;
  intentHash: string;
  proposedHash: string;
  proposedBytes: number;
  diff: MemoryDiff;
  apply: "blocked";
  writeAuthority: "none";
  automaticWrite: false;
  requiresHumanConfirmation: true;
  reason: "memory_writes_require_human_confirmation";
  applyEndpoint: {
    method: "POST";
    path: string;
    requiresConfirm: true;
    requiresBaselineHash: true;
    intentHashOptional: true;
  };
}

export interface MemoryEntryStaleApplyTarget {
  entryId: string;
  reason?: string;
  line?: number;
  confirm: boolean;
  baselineHash: string;
  intentHash?: string;
}

export interface MemoryEntryStaleReceipt {
  revision: "memory-entry-stale-apply-v1";
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: "project_memory";
    relativePath: "PROJECT_MEMORY.md";
    scope: "workspace";
  };
  entry: {
    id: string;
    title: string;
    line: number;
    status: "stale";
    staleReason: string | null;
  };
  applied: boolean;
  unchanged: boolean;
  confirmation: "explicit_user_confirmation";
  writeAuthority: "confirmed_user";
  automaticWrite: false;
  reason: "entry_marked_stale" | "entry_already_stale";
  audit: {
    previouslyPresent: true;
    oldHash: string;
    newHash: string;
    oldBytes: number;
    newBytes: number;
    entryCount: number;
    diagnosticCount: number;
    changedLines: number;
    otherLinesPreserved: true;
    replacedAt: number | null;
  };
}

export interface DocumentLine {
  text: string;
  ending: string;
}

export interface MetadataLine {
  index: number;
  key: string;
  value: string;
}

export interface EntryBlock {
  id: string;
  headingIndex: number;
  headingLine: number;
  title: string;
  endIndex: number;
  metadata: MetadataLine[];
}

export interface ResolvedEntry {
  block: EntryBlock;
  entry: MemoryEntry;
  statusIndex: number | null;
  staleIndex: number | null;
}

export interface CurrentMemory {
  text: string;
  hash: string;
  bytes: number;
}

export interface StaleCandidate {
  proposed: string;
  changed: boolean;
  patch: MemoryEntryStalePatch;
}
