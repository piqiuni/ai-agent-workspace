import type { HostPathSemantics } from "./contracts.js";
import type { HostConfig } from "./db.js";
import { ensureHostEnabled } from "./hostDisabled.js";
import {
  readWorkspaceMemoryDocuments,
  type MemoryReadRuntime,
} from "./memoryRead.js";
import {
  buildMemoryDiff,
  memoryContentHash,
  parseProjectMemory,
  type MemoryDiff,
  type MemoryEntry,
  type MemoryEntryStatus,
} from "./memoryScope.js";
import {
  applyWorkspaceMemory,
  type MemoryApplyOptions,
  type MemoryApplyRuntime,
} from "./memoryWrite.js";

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

interface DocumentLine {
  text: string;
  ending: string;
}

interface MetadataLine {
  index: number;
  key: string;
  value: string;
}

interface EntryBlock {
  id: string;
  headingIndex: number;
  headingLine: number;
  title: string;
  endIndex: number;
  metadata: MetadataLine[];
}

interface ResolvedEntry {
  block: EntryBlock;
  entry: MemoryEntry;
  statusIndex: number | null;
  staleIndex: number | null;
}

interface CurrentMemory {
  text: string;
  hash: string;
  bytes: number;
}

interface StaleCandidate {
  proposed: string;
  changed: boolean;
  patch: MemoryEntryStalePatch;
}

const METADATA_LINE = /^\s*[-*]\s+([A-Za-z][A-Za-z _-]*)\s*:\s*(.*?)\s*$/;
const ENTRY_ID = /^project_memory:([1-9]\d{0,5})$/;
const HASH = /^[a-f0-9]{64}$/;

function metadataKey(value: string): string {
  return value.trim().toLowerCase().replace(/[_\s]+/g, "-");
}

/** Split without normalizing CRLF, so a splice can reproduce the original bytes. */
function splitDocumentLines(markdown: string): DocumentLine[] {
  if (markdown === "") return [{ text: "", ending: "" }];
  const lines: DocumentLine[] = [];
  let start = 0;
  while (start < markdown.length) {
    const newline = markdown.indexOf("\n", start);
    if (newline < 0) {
      lines.push({ text: markdown.slice(start), ending: "" });
      break;
    }
    const carriageReturn = newline > start && markdown.charCodeAt(newline - 1) === 13;
    const end = carriageReturn ? newline - 1 : newline;
    lines.push({
      text: markdown.slice(start, end),
      ending: carriageReturn ? "\r\n" : "\n",
    });
    start = newline + 1;
  }
  return lines;
}

function joinDocumentLines(lines: DocumentLine[]): string {
  return lines.map((line) => line.text + line.ending).join("");
}

/**
 * The heading scan mirrors parseProjectMemory: fenced blocks are not entries,
 * and only `##` (not `###`) starts an entry. Ids are the heading position, so
 * they stay aligned with the read API.
 */
function scanEntryBlocks(markdown: string): EntryBlock[] {
  const lines = splitDocumentLines(markdown);
  const headings: Array<{ index: number; line: number; title: string }> = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]?.text ?? "";
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^##(?!#)\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    headings.push({
      index,
      line: index + 1,
      title: (match[1] ?? "").trim(),
    });
  }

  return headings.map((heading, position) => {
    const endIndex = headings[position + 1]?.index ?? lines.length;
    const metadata: MetadataLine[] = [];
    let index = heading.index + 1;
    while (index < endIndex) {
      const text = lines[index]?.text ?? "";
      if (text.trim() === "") {
        index += 1;
        continue;
      }
      const match = METADATA_LINE.exec(text);
      if (!match) break;
      metadata.push({
        index,
        key: metadataKey(match[1] ?? ""),
        value: match[2] ?? "",
      });
      index += 1;
    }
    return {
      id: `project_memory:${position + 1}`,
      headingIndex: heading.index,
      headingLine: heading.line,
      title: heading.title,
      endIndex,
      metadata,
    };
  });
}

function entryPosition(entryId: string): number {
  if (typeof entryId !== "string") {
    throw new MemoryEntryEditError("invalid_entry_id", "entryId must be a string");
  }
  const match = ENTRY_ID.exec(entryId.trim());
  if (!match) {
    throw new MemoryEntryEditError(
      "invalid_entry_id",
      "entryId must be a stable id such as project_memory:2",
    );
  }
  return Number(match[1]);
}

function anchorLine(line: number | undefined): number | undefined {
  if (line === undefined) return undefined;
  if (!Number.isSafeInteger(line) || line < 1) {
    throw new MemoryEntryEditError(
      "invalid_entry_id",
      "line anchor must be a positive integer",
    );
  }
  return line;
}

function normalizeReason(reason: string | undefined): string | null {
  if (reason === undefined || reason === null) return null;
  if (typeof reason !== "string") {
    throw new MemoryEntryEditError("invalid_reason", "reason must be a string");
  }
  const text = reason.trim();
  if (text === "") return null;
  if (
    text.length > MAX_MEMORY_ENTRY_STALE_REASON_LENGTH ||
    /[\u0000-\u001f]/.test(text)
  ) {
    throw new MemoryEntryEditError(
      "invalid_reason",
      `reason must be 1-${MAX_MEMORY_ENTRY_STALE_REASON_LENGTH} printable characters`,
    );
  }
  return text;
}

function resolveEntry(
  markdown: string,
  entryId: string,
  line: number | undefined,
): ResolvedEntry {
  const position = entryPosition(entryId);
  const anchor = anchorLine(line);
  const blocks = scanEntryBlocks(markdown);
  const block = blocks[position - 1];
  if (!block) {
    throw new MemoryEntryEditError(
      "entry_not_found",
      "the requested PROJECT_MEMORY.md entry does not exist",
    );
  }
  if (anchor !== undefined && anchor !== block.headingLine) {
    throw new MemoryEntryEditError(
      "entry_anchor_mismatch",
      "the entry moved since it was read; review a fresh intent",
    );
  }
  if (!block.title) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the entry heading is empty",
    );
  }

  const parsed = parseProjectMemory(markdown);
  const entry = parsed.entries.find((candidate) => candidate.id === entryId);
  if (!entry) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the entry is missing source, date, applies-to, or has an invalid metadata field",
    );
  }

  const statusLines = block.metadata.filter((line) => line.key === "status");
  const staleLines = block.metadata.filter((line) => line.key === "stale-reason");
  if (statusLines.length > 1 || staleLines.length > 1) {
    throw new MemoryEntryEditError(
      "entry_ambiguous",
      "the entry declares duplicate status or stale-reason metadata",
    );
  }

  const statusIndex = statusLines[0]?.index ?? null;
  const staleIndex = staleLines[0]?.index ?? null;
  // Status metadata buried in the body is readable by the parser but cannot be
  // revised without touching the body, so it is refused instead.
  if (entry.status === "stale" && statusIndex === null) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the stale status is outside the entry metadata region",
    );
  }
  if (entry.staleReason !== null && staleIndex === null) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the stale reason is outside the entry metadata region",
    );
  }

  return { block, entry, statusIndex, staleIndex };
}

function buildStaleCandidate(
  markdown: string,
  resolved: ResolvedEntry,
  reason: string | null,
): StaleCandidate {
  const lines = splitDocumentLines(markdown);
  const insertions = new Map<number, string[]>();
  const replacements = new Map<number, string>();
  const deletions = new Set<number>();
  const changes: MemoryEntryStaleChange[] = [];

  let statusAnchor: number;
  if (resolved.statusIndex !== null) {
    const before = lines[resolved.statusIndex]?.text ?? "";
    replacements.set(resolved.statusIndex, "- status: stale");
    statusAnchor = resolved.statusIndex;
    if (before !== "- status: stale") {
      changes.push({
        kind: "replaced",
        line: resolved.statusIndex + 1,
        before,
        after: "- status: stale",
      });
    }
  } else {
    const primaryMetadata = resolved.block.metadata.filter(
      (line) => line.key !== "status" && line.key !== "stale-reason",
    );
    const anchor =
      primaryMetadata[primaryMetadata.length - 1]?.index ?? resolved.block.headingIndex;
    const inserted = insertions.get(anchor) ?? [];
    inserted.push("- status: stale");
    insertions.set(anchor, inserted);
    statusAnchor = anchor;
    changes.push({
      kind: "added",
      line: anchor + 2,
      before: null,
      after: "- status: stale",
    });
  }

  if (reason !== null) {
    if (resolved.staleIndex !== null) {
      const before = lines[resolved.staleIndex]?.text ?? "";
      replacements.set(resolved.staleIndex, `- stale-reason: ${reason}`);
      if (before !== `- stale-reason: ${reason}`) {
        changes.push({
          kind: "replaced",
          line: resolved.staleIndex + 1,
          before,
          after: `- stale-reason: ${reason}`,
        });
      }
    } else {
      let anchor = statusAnchor;
      let insertedLine = statusAnchor + 2;
      if (resolved.statusIndex === null) {
        // The stale reason follows the status line inserted in the same batch.
        anchor = statusAnchor;
        insertedLine = statusAnchor + 3;
      } else {
        anchor = resolved.statusIndex;
        insertedLine = resolved.statusIndex + 2;
      }
      const inserted = insertions.get(anchor) ?? [];
      inserted.push(`- stale-reason: ${reason}`);
      insertions.set(anchor, inserted);
      changes.push({
        kind: "added",
        line: insertedLine,
        before: null,
        after: `- stale-reason: ${reason}`,
      });
    }
  } else if (resolved.staleIndex !== null) {
    deletions.add(resolved.staleIndex);
    changes.push({
      kind: "removed",
      line: resolved.staleIndex + 1,
      before: lines[resolved.staleIndex]?.text ?? "",
      after: null,
    });
  }

  const output: DocumentLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!deletions.has(index)) {
      output.push({
        text: replacements.get(index) ?? line.text,
        ending: line.ending,
      });
    }
    const inserted = insertions.get(index);
    if (!inserted || inserted.length === 0) continue;
    if (line.ending === "") {
      // Inserting after a final unterminated line must terminate that line and
      // leave the new final line without an added trailing newline.
      if (output.length > 0) output[output.length - 1]!.ending = "\n";
      inserted.forEach((text, position) => {
        output.push({
          text,
          ending: position === inserted.length - 1 ? "" : "\n",
        });
      });
    } else {
      inserted.forEach((text) => {
        output.push({ text, ending: line.ending });
      });
    }
  }

  const proposed = joinDocumentLines(output);
  const revised = parseProjectMemory(proposed).entries.find(
    (entry) => entry.id === resolved.entry.id,
  );
  if (!revised || revised.status !== "stale" || revised.staleReason !== reason) {
    throw new MemoryEntryEditError(
      "entry_malformed",
      "the entry metadata could not be revised safely",
    );
  }

  return {
    proposed,
    changed: proposed !== markdown,
    patch: {
      entryId: resolved.entry.id,
      title: resolved.entry.title,
      line: resolved.block.headingLine,
      operation: "mark_stale",
      previousStatus: resolved.entry.status,
      status: "stale",
      previousStaleReason: resolved.entry.staleReason,
      staleReason: reason,
      changed: proposed !== markdown,
      changes,
    },
  };
}

async function readCurrentMemory(
  config: HostConfig,
  scope: MemoryEntryStaleScope,
  runtime: MemoryEntryStaleRuntime,
): Promise<CurrentMemory> {
  const reads = await readWorkspaceMemoryDocuments(
    config,
    {
      workspaceId: scope.workspaceId,
      root: scope.root,
      semantics: scope.semantics,
    },
    { runRemoteAsync: runtime.runRemoteAsync },
    [MEMORY_ENTRY_STALE_DOCUMENT],
  );
  const read = reads[0];
  if (!read) {
    throw new MemoryEntryEditError(
      "document_unreadable",
      "PROJECT_MEMORY.md was not read",
    );
  }
  if (read.status === "missing") {
    throw new MemoryEntryEditError(
      "document_missing",
      "PROJECT_MEMORY.md does not exist",
    );
  }
  if (read.status === "error") {
    if (read.error === "symlink_not_allowed") {
      throw new MemoryEntryEditError(
        "document_symlink",
        "PROJECT_MEMORY.md must not be a symbolic link",
      );
    }
    if (read.error === "outside_workspace_root") {
      throw new MemoryEntryEditError(
        "document_escaped",
        "PROJECT_MEMORY.md resolves outside the verified Workspace",
      );
    }
    if (read.error === "not_a_file") {
      throw new MemoryEntryEditError(
        "document_not_file",
        "PROJECT_MEMORY.md is not a file",
      );
    }
    throw new MemoryEntryEditError(
      "document_unreadable",
      "PROJECT_MEMORY.md is not readable",
    );
  }
  if (read.status !== "present" || read.text === null) {
    throw new MemoryEntryEditError(
      "document_unreadable",
      "PROJECT_MEMORY.md is not readable",
    );
  }
  if (read.truncated) {
    throw new MemoryEntryEditError(
      "document_truncated",
      "PROJECT_MEMORY.md is too large for a bounded entry edit",
    );
  }
  return {
    text: read.text,
    hash: memoryContentHash(read.text),
    bytes: read.bytes ?? Buffer.byteLength(read.text, "utf8"),
  };
}

function documentDescriptor(): MemoryEntryStaleIntent["document"] {
  return {
    kind: "project_memory",
    relativePath: MEMORY_ENTRY_STALE_DOCUMENT,
    scope: "workspace",
  };
}

export async function buildEntryStaleIntent(
  config: HostConfig,
  scope: MemoryEntryStaleScope,
  target: MemoryEntryStaleTarget,
  runtime: MemoryEntryStaleRuntime = {},
): Promise<MemoryEntryStaleIntent> {
  ensureHostEnabled(config);
  const entryId = typeof target.entryId === "string" ? target.entryId.trim() : "";
  const reason = normalizeReason(target.reason);
  const line = anchorLine(target.line);
  const current = await readCurrentMemory(config, scope, runtime);
  const resolved = resolveEntry(current.text, entryId, line);
  const candidate = buildStaleCandidate(current.text, resolved, reason);

  return {
    revision: "memory-entry-stale-intent-v1",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId ?? null,
    hostId: scope.hostId ?? "",
    document: documentDescriptor(),
    entry: {
      id: resolved.entry.id,
      title: resolved.entry.title,
      line: resolved.block.headingLine,
      status: resolved.entry.status,
      staleReason: resolved.entry.staleReason,
    },
    targetEntryId: resolved.entry.id,
    patch: candidate.patch,
    baseline: {
      state: "present",
      hash: current.hash,
      bytes: current.bytes,
    },
    baselineHash: current.hash,
    baselineBytes: current.bytes,
    intentHash: memoryContentHash(candidate.proposed),
    proposedHash: memoryContentHash(candidate.proposed),
    proposedBytes: Buffer.byteLength(candidate.proposed, "utf8"),
    diff: buildMemoryDiff(current.text, candidate.proposed),
    apply: "blocked",
    writeAuthority: "none",
    automaticWrite: false,
    requiresHumanConfirmation: true,
    reason: "memory_writes_require_human_confirmation",
    applyEndpoint: {
      method: "POST",
      path: `/api/workspaces/${scope.workspaceId}/memory/entries/${encodeURIComponent(
        resolved.entry.id,
      )}/stale-apply`,
      requiresConfirm: true,
      requiresBaselineHash: true,
      intentHashOptional: true,
    },
  };
}

export async function applyEntryStale(
  config: HostConfig,
  scope: MemoryEntryStaleScope,
  target: MemoryEntryStaleApplyTarget,
  runtime: MemoryEntryStaleRuntime = {},
  options: MemoryApplyOptions = {},
): Promise<MemoryEntryStaleReceipt> {
  ensureHostEnabled(config);
  if (target.confirm !== true) {
    throw new MemoryEntryEditError(
      "confirmation_required",
      "confirm must be true; entry metadata is never written automatically",
    );
  }
  const entryId = typeof target.entryId === "string" ? target.entryId.trim() : "";
  const reason = normalizeReason(target.reason);
  const line = anchorLine(target.line);
  const baselineHash =
    typeof target.baselineHash === "string" ? target.baselineHash.trim() : "";
  if (!HASH.test(baselineHash)) {
    throw new MemoryEntryEditError(
      "baseline_invalid",
      "baselineHash must be the 64-character hash from the reviewed intent",
    );
  }
  const intentHash =
    target.intentHash === undefined || target.intentHash === null
      ? null
      : String(target.intentHash).trim();
  if (intentHash !== null && !HASH.test(intentHash)) {
    throw new MemoryEntryEditError(
      "intent_mismatch",
      "intentHash must be the 64-character hash from the reviewed intent",
    );
  }

  const current = await readCurrentMemory(config, scope, runtime);
  if (current.hash !== baselineHash) {
    throw new MemoryEntryEditError(
      "baseline_mismatch",
      "PROJECT_MEMORY.md changed since the intent was reviewed",
      current.hash,
    );
  }
  const resolved = resolveEntry(current.text, entryId, line);
  const candidate = buildStaleCandidate(current.text, resolved, reason);
  if (intentHash !== null && memoryContentHash(candidate.proposed) !== intentHash) {
    throw new MemoryEntryEditError(
      "intent_mismatch",
      "the confirmed intent does not match this entry and reason",
    );
  }

  const parsed = parseProjectMemory(current.text);
  if (!candidate.changed) {
    return {
      revision: "memory-entry-stale-apply-v1",
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null,
      hostId: scope.hostId ?? "",
      document: documentDescriptor(),
      entry: {
        id: resolved.entry.id,
        title: resolved.entry.title,
        line: resolved.block.headingLine,
        status: "stale",
        staleReason: reason,
      },
      applied: false,
      unchanged: true,
      confirmation: "explicit_user_confirmation",
      writeAuthority: "confirmed_user",
      automaticWrite: false,
      reason: "entry_already_stale",
      audit: {
        previouslyPresent: true,
        oldHash: current.hash,
        newHash: current.hash,
        oldBytes: current.bytes,
        newBytes: current.bytes,
        entryCount: parsed.entries.length,
        diagnosticCount: parsed.diagnostics.length,
        changedLines: 0,
        otherLinesPreserved: true,
        replacedAt: null,
      },
    };
  }

  const receipt = await applyWorkspaceMemory(
    config,
    {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId ?? null,
      hostId: scope.hostId,
      root: scope.root,
      semantics: scope.semantics,
    },
    {
      document: MEMORY_ENTRY_STALE_DOCUMENT,
      content: candidate.proposed,
      baselineHash,
    },
    runtime,
    options,
  );

  return {
    revision: "memory-entry-stale-apply-v1",
    workspaceId: scope.workspaceId,
    projectId: scope.projectId ?? null,
    hostId: scope.hostId ?? "",
    document: documentDescriptor(),
    entry: {
      id: resolved.entry.id,
      title: resolved.entry.title,
      line: resolved.block.headingLine,
      status: "stale",
      staleReason: reason,
    },
    applied: true,
    unchanged: false,
    confirmation: "explicit_user_confirmation",
    writeAuthority: "confirmed_user",
    automaticWrite: false,
    reason: "entry_marked_stale",
    audit: {
      previouslyPresent: true,
      oldHash: receipt.audit.oldHash ?? baselineHash,
      newHash: receipt.audit.newHash,
      oldBytes: receipt.audit.oldBytes ?? current.bytes,
      newBytes: receipt.audit.newBytes,
      entryCount: receipt.audit.entryCount,
      diagnosticCount: receipt.audit.diagnosticCount,
      changedLines: candidate.patch.changes.length,
      otherLinesPreserved: true,
      replacedAt: receipt.audit.replacedAt,
    },
  };
}
