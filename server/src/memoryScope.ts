import crypto from "node:crypto";
import { HostPathError } from "./hostPath.js";
import { resolveWorkspaceRef, type WorkspacePathContext } from "./hostPath.js";

/**
 * Read-only Markdown memory contract for one verified Workspace.
 *
 * The three document kinds have different authority and must not be merged:
 * AGENTS.md is an instruction, PROJECT_MEMORY.md is durable fact/decision
 * memory, and the user-level MEMORY.md is an index. This module is pure: it
 * never reads a file, consults the Gateway home directory, or writes anything.
 */

export const WORKSPACE_MEMORY_DOCUMENTS = ["AGENTS.md", "PROJECT_MEMORY.md"] as const;
export type WorkspaceMemoryDocumentName = (typeof WORKSPACE_MEMORY_DOCUMENTS)[number];

/** Baseline marker used when the target memory document does not exist yet. */
export const MISSING_MEMORY_HASH = "missing";

export function memoryBufferHash(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function memoryContentHash(text: string): string {
  return memoryBufferHash(Buffer.from(text, "utf8"));
}

export type MemoryDocumentKind = "rules" | "project_memory" | "user_memory_index";
export type MemoryDocumentAuthority = "instruction" | "fact_and_decision" | "index";

export interface MemoryEntryMetadataContract {
  required: boolean;
  fields: Array<"source" | "date" | "appliesTo">;
  dateFormat: "YYYY-MM-DD" | null;
  staleMarker: string | null;
}

export interface MemoryDocumentDescriptor {
  kind: MemoryDocumentKind;
  relativePath: string;
  scope: "workspace" | "user";
  authority: MemoryDocumentAuthority;
  precedence: number;
  readable: boolean;
  writable: false;
  automaticWrite: false;
  requiresHumanConfirmation: true;
  entryMetadata: MemoryEntryMetadataContract;
  unresolvedReason: string | null;
}

const RULES_DESCRIPTOR: MemoryDocumentDescriptor = {
  kind: "rules",
  relativePath: "AGENTS.md",
  scope: "workspace",
  authority: "instruction",
  precedence: 1,
  readable: true,
  writable: false,
  automaticWrite: false,
  requiresHumanConfirmation: true,
  entryMetadata: {
    required: false,
    fields: [],
    dateFormat: null,
    staleMarker: null,
  },
  unresolvedReason: null,
};

const PROJECT_MEMORY_DESCRIPTOR: MemoryDocumentDescriptor = {
  kind: "project_memory",
  relativePath: "PROJECT_MEMORY.md",
  scope: "workspace",
  authority: "fact_and_decision",
  precedence: 2,
  readable: true,
  writable: false,
  automaticWrite: false,
  requiresHumanConfirmation: true,
  entryMetadata: {
    required: true,
    fields: ["source", "date", "appliesTo"],
    dateFormat: "YYYY-MM-DD",
    staleMarker: "stale",
  },
  unresolvedReason: null,
};

const USER_MEMORY_INDEX_DESCRIPTOR: MemoryDocumentDescriptor = {
  kind: "user_memory_index",
  relativePath: "MEMORY.md",
  scope: "user",
  authority: "index",
  precedence: 0,
  readable: false,
  writable: false,
  automaticWrite: false,
  requiresHumanConfirmation: true,
  entryMetadata: {
    required: true,
    fields: ["source", "date", "appliesTo"],
    dateFormat: "YYYY-MM-DD",
    staleMarker: "stale",
  },
  unresolvedReason:
    "user MEMORY.md is outside a verified Workspace root; this slice declares the index boundary without reading a home directory",
};

export function memoryDocumentDescriptors(): MemoryDocumentDescriptor[] {
  return [RULES_DESCRIPTOR, PROJECT_MEMORY_DESCRIPTOR, USER_MEMORY_INDEX_DESCRIPTOR];
}

export function isWorkspaceMemoryDocumentName(value: string): boolean {
  return (WORKSPACE_MEMORY_DOCUMENTS as readonly string[]).includes(value);
}

/**
 * Bind a canonical document name to an absolute Host path inside a verified
 * Workspace. Anything other than the two exact names is rejected before any
 * lexical resolution, so callers cannot smuggle `..`, absolute paths, or a
 * reference into another Workspace.
 */
export function bindWorkspaceMemoryDocument(
  name: string,
  scope: WorkspacePathContext,
): string {
  if (!isWorkspaceMemoryDocumentName(name)) {
    throw new HostPathError(
      "invalid_path",
      "memory document must be AGENTS.md or PROJECT_MEMORY.md",
    );
  }
  return resolveWorkspaceRef(`workspace:${scope.workspaceId}/${name}`, scope);
}

export type MemoryEntryStatus = "active" | "stale";

export interface MemoryEntry {
  id: string;
  title: string;
  source: string;
  date: string;
  appliesTo: string;
  status: MemoryEntryStatus;
  staleReason: string | null;
  line: number;
}

export type MemoryEntryDiagnosticReason =
  | "missing_metadata"
  | "invalid_date"
  | "invalid_source"
  | "invalid_applies_to"
  | "invalid_status";

export interface MemoryEntryDiagnostic {
  line: number;
  title: string | null;
  reason: MemoryEntryDiagnosticReason;
  missing: Array<"source" | "date" | "appliesTo">;
  detail: string;
}

export interface ProjectMemoryParse {
  entries: MemoryEntry[];
  diagnostics: MemoryEntryDiagnostic[];
  truncated: boolean;
}

const MAX_MEMORY_ENTRIES = 200;
const MAX_TITLE_LENGTH = 200;
const MAX_SOURCE_LENGTH = 500;
const MAX_APPLIES_TO_LENGTH = 200;
const MAX_STALE_REASON_LENGTH = 500;

function cleanValue(value: string, maximum: number): string | null {
  const text = value.trim();
  if (!text || text.length > maximum || /[\u0000-\u001f]/.test(text)) return null;
  return text;
}

function validDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

function metadataKey(value: string): string {
  return value.trim().toLowerCase().replace(/[_\s]+/g, "-");
}

function sectionMetadata(
  lines: string[],
  start: number,
  end: number,
): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = start; index < end; index += 1) {
    const match = /^\s*[-*]\s+([A-Za-z][A-Za-z _-]*)\s*:\s*(.*?)\s*$/.exec(lines[index] ?? "");
    if (!match) continue;
    const key = metadataKey(match[1] ?? "");
    if (!values.has(key)) values.set(key, match[2] ?? "");
  }
  return values;
}

/**
 * Parse `##` level-2 entries from PROJECT_MEMORY.md. Each entry carries its
 * own provenance instead of inheriting a document-wide claim. Entries missing
 * source/date/applies-to are reported as diagnostics and are not returned as
 * usable memory.
 */
export function parseProjectMemory(markdown: string): ProjectMemoryParse {
  const lines = markdown.split(/\r?\n/);
  const headings: Array<{ line: number; title: string }> = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^##(?!#)\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const title = cleanValue(match[1] ?? "", MAX_TITLE_LENGTH);
    headings.push({ line: index + 1, title: title ?? "" });
  }

  const entries: MemoryEntry[] = [];
  const diagnostics: MemoryEntryDiagnostic[] = [];
  let truncated = false;

  for (let position = 0; position < headings.length; position += 1) {
    if (entries.length >= MAX_MEMORY_ENTRIES) {
      truncated = true;
      break;
    }
    const heading = headings[position];
    if (!heading) break;
    if (!heading.title) {
      diagnostics.push({
        line: heading.line,
        title: null,
        reason: "missing_metadata",
        missing: ["source", "date", "appliesTo"],
        detail: "entry heading is empty",
      });
      continue;
    }
    const nextLine = headings[position + 1]?.line ?? lines.length + 1;
    const metadata = sectionMetadata(lines, heading.line, nextLine - 1);
    const source = metadata.get("source") ?? "";
    const date = metadata.get("date") ?? "";
    const appliesTo = metadata.get("applies-to") ?? metadata.get("applies") ?? "";
    const missing: Array<"source" | "date" | "appliesTo"> = [];
    if (!source.trim()) missing.push("source");
    if (!date.trim()) missing.push("date");
    if (!appliesTo.trim()) missing.push("appliesTo");
    if (missing.length > 0) {
      diagnostics.push({
        line: heading.line,
        title: heading.title,
        reason: "missing_metadata",
        missing,
        detail: "entry must declare source, date and applies-to",
      });
      continue;
    }

    if (!validDate(date.trim())) {
      diagnostics.push({
        line: heading.line,
        title: heading.title,
        reason: "invalid_date",
        missing: [],
        detail: "date must be YYYY-MM-DD",
      });
      continue;
    }
    const cleanSource = cleanValue(source, MAX_SOURCE_LENGTH);
    if (!cleanSource) {
      diagnostics.push({
        line: heading.line,
        title: heading.title,
        reason: "invalid_source",
        missing: [],
        detail: `source must be 1-${MAX_SOURCE_LENGTH} printable characters`,
      });
      continue;
    }
    const cleanAppliesTo = cleanValue(appliesTo, MAX_APPLIES_TO_LENGTH);
    if (!cleanAppliesTo) {
      diagnostics.push({
        line: heading.line,
        title: heading.title,
        reason: "invalid_applies_to",
        missing: [],
        detail: `applies-to must be 1-${MAX_APPLIES_TO_LENGTH} printable characters`,
      });
      continue;
    }

    const rawStatus = metadata.get("status")?.trim().toLowerCase() ?? "active";
    if (rawStatus !== "active" && rawStatus !== "stale") {
      diagnostics.push({
        line: heading.line,
        title: heading.title,
        reason: "invalid_status",
        missing: [],
        detail: "status must be active or stale",
      });
      continue;
    }
    const staleReason = cleanValue(
      metadata.get("stale-reason") ?? "",
      MAX_STALE_REASON_LENGTH,
    );

    entries.push({
      id: `project_memory:${position + 1}`,
      title: heading.title,
      source: cleanSource,
      date: date.trim(),
      appliesTo: cleanAppliesTo,
      status: rawStatus === "stale" ? "stale" : "active",
      staleReason: rawStatus === "stale" ? staleReason : null,
      line: heading.line,
    });
  }

  return { entries, diagnostics, truncated };
}

export type MemoryDocumentReadStatus = "present" | "missing" | "unsupported" | "error";

export interface MemoryDocumentRead {
  name: WorkspaceMemoryDocumentName;
  status: MemoryDocumentReadStatus;
  bytes: number | null;
  truncated: boolean;
  text: string | null;
  error: string | null;
}

export interface MemoryIndexDocument {
  kind: MemoryDocumentKind;
  relativePath: string;
  status: MemoryDocumentReadStatus;
  bytes: number | null;
  truncated: boolean;
  entryCount: number | null;
  error: string | null;
}

export interface WorkspaceMemoryIndex {
  revision: "memory-index-v1";
  computedAt: number;
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  root: string;
  documents: MemoryIndexDocument[];
  entries: MemoryEntry[];
  diagnostics: MemoryEntryDiagnostic[];
  userIndex: {
    descriptor: MemoryDocumentDescriptor;
    status: "unresolved";
  };
  boundaries: {
    crossProjectReads: false;
    crossHostReads: false;
    userHomeReads: false;
    fileWrites: false;
    providerCalls: false;
  };
}

export interface MemoryIndexInput {
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  root: string;
  reads: MemoryDocumentRead[];
  computedAt?: number;
}

export function buildWorkspaceMemoryIndex(input: MemoryIndexInput): WorkspaceMemoryIndex {
  const byName = new Map(input.reads.map((read) => [read.name, read]));
  const projectRead = byName.get("PROJECT_MEMORY.md");
  const parsed =
    projectRead?.status === "present" && projectRead.text !== null
      ? parseProjectMemory(projectRead.text)
      : { entries: [], diagnostics: [], truncated: false };

  const documentIndex: MemoryIndexDocument[] = WORKSPACE_MEMORY_DOCUMENTS.map((name) => {
    const read = byName.get(name);
    const descriptor =
      name === "AGENTS.md" ? RULES_DESCRIPTOR : PROJECT_MEMORY_DESCRIPTOR;
    return {
      kind: descriptor.kind,
      relativePath: name,
      status: read?.status ?? "error",
      bytes: read?.bytes ?? null,
      truncated: read?.truncated ?? false,
      entryCount:
        descriptor.kind === "project_memory" && read?.status === "present"
          ? parsed.entries.length
          : null,
      error: read?.error ?? (read ? null : "memory document was not read"),
    };
  });

  return {
    revision: "memory-index-v1",
    computedAt: input.computedAt ?? Date.now(),
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    hostId: input.hostId,
    root: input.root,
    documents: documentIndex,
    entries: parsed.entries,
    diagnostics: parsed.diagnostics,
    userIndex: {
      descriptor: USER_MEMORY_INDEX_DESCRIPTOR,
      status: "unresolved",
    },
    boundaries: {
      crossProjectReads: false,
      crossHostReads: false,
      userHomeReads: false,
      fileWrites: false,
      providerCalls: false,
    },
  };
}

export type MemoryDiffLineKind = "context" | "added" | "removed";

export interface MemoryDiffLine {
  kind: MemoryDiffLineKind;
  text: string;
}

export interface MemoryDiff {
  revision: "memory-diff-v1";
  changed: boolean;
  beforeBytes: number;
  afterBytes: number;
  truncated: boolean;
  lines: MemoryDiffLine[];
}

const MAX_DIFF_INPUT_LINES = 600;
const MAX_DIFF_OUTPUT_LINES = 400;

function bytesOf(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/**
 * Line-level LCS diff capped at 600 input lines per side. Oversized documents
 * report `truncated` and no line list instead of allocating unbounded memory.
 */
export function buildMemoryDiff(before: string, after: string): MemoryDiff {
  const beforeLines = before.split(/\r?\n/);
  const afterLines = after.split(/\r?\n/);
  const changed = before !== after;
  if (changed && (beforeLines.length > MAX_DIFF_INPUT_LINES || afterLines.length > MAX_DIFF_INPUT_LINES)) {
    return {
      revision: "memory-diff-v1",
      changed,
      beforeBytes: bytesOf(before),
      afterBytes: bytesOf(after),
      truncated: true,
      lines: [],
    };
  }

  const table = Array.from(
    { length: beforeLines.length + 1 },
    () => new Uint32Array(afterLines.length + 1),
  );
  for (let left = beforeLines.length - 1; left >= 0; left -= 1) {
    for (let right = afterLines.length - 1; right >= 0; right -= 1) {
      const row = table[left]!;
      const below = table[left + 1]!;
      row[right] =
        beforeLines[left] === afterLines[right]
          ? below[right + 1]! + 1
          : Math.max(below[right]!, row[right + 1]!);
    }
  }

  const lines: MemoryDiffLine[] = [];
  let truncated = false;
  let left = 0;
  let right = 0;
  while (left < beforeLines.length || right < afterLines.length) {
    if (lines.length >= MAX_DIFF_OUTPUT_LINES) {
      truncated = true;
      break;
    }
    const beforeLine = beforeLines[left];
    const afterLine = afterLines[right];
    if (
      left < beforeLines.length &&
      right < afterLines.length &&
      beforeLine === afterLine
    ) {
      lines.push({ kind: "context", text: beforeLine! });
      left += 1;
      right += 1;
    } else if (
      right < afterLines.length &&
      (left >= beforeLines.length ||
        table[left]![right + 1]! > table[left + 1]![right]!)
    ) {
      lines.push({ kind: "added", text: afterLine! });
      right += 1;
    } else {
      lines.push({ kind: "removed", text: beforeLine! });
      left += 1;
    }
  }

  return {
    revision: "memory-diff-v1",
    changed,
    beforeBytes: bytesOf(before),
    afterBytes: bytesOf(after),
    truncated,
    lines,
  };
}

export interface MemoryDiffIntent {
  revision: "memory-diff-intent-v1";
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: {
    kind: MemoryDocumentKind;
    relativePath: WorkspaceMemoryDocumentName;
    scope: "workspace";
  };
  currentReadable: boolean;
  currentBytes: number | null;
  proposedBytes: number;
  baseline: {
    state: "present" | "missing" | "truncated" | "unreadable";
    hash: string | null;
  };
  proposedHash: string;
  diff: MemoryDiff;
  apply: "blocked";
  writeAuthority: "none";
  automaticWrite: false;
  requiresHumanConfirmation: true;
  reason: "memory_writes_require_human_confirmation";
  applyEndpoint: {
    method: "POST";
    path: string;
    requiresBaselineHash: true;
  };
}

export function buildMemoryDiffIntent(input: {
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  document: WorkspaceMemoryDocumentName;
  current: string | null;
  proposed: string;
  currentState?: "present" | "missing" | "truncated" | "unreadable";
}): MemoryDiffIntent {
  const descriptor =
    input.document === "AGENTS.md" ? RULES_DESCRIPTOR : PROJECT_MEMORY_DESCRIPTOR;
  const baselineState =
    input.currentState ?? (input.current === null ? "unreadable" : "present");
  const baselineHash =
    baselineState === "present" && input.current !== null
      ? memoryContentHash(input.current)
      : baselineState === "missing"
        ? MISSING_MEMORY_HASH
        : null;
  const diff =
    input.current === null
      ? {
          revision: "memory-diff-v1" as const,
          changed: true,
          beforeBytes: 0,
          afterBytes: bytesOf(input.proposed),
          truncated: true,
          lines: [],
        }
      : buildMemoryDiff(input.current, input.proposed);
  return {
    revision: "memory-diff-intent-v1",
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    hostId: input.hostId,
    document: {
      kind: descriptor.kind,
      relativePath: input.document,
      scope: "workspace",
    },
    currentReadable: input.current !== null,
    currentBytes: input.current === null ? null : bytesOf(input.current),
    proposedBytes: bytesOf(input.proposed),
    baseline: {
      state: baselineState,
      hash: baselineHash,
    },
    proposedHash: memoryContentHash(input.proposed),
    diff,
    apply: "blocked",
    writeAuthority: "none",
    automaticWrite: false,
    requiresHumanConfirmation: true,
    reason: "memory_writes_require_human_confirmation",
    applyEndpoint: {
      method: "POST",
      path: `/api/workspaces/${input.workspaceId}/memory/apply`,
      requiresBaselineHash: true,
    },
  };
}
