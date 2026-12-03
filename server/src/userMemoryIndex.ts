import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type MemoryIndexEntryProjection,
  type MemoryIndexQuery,
  type MemoryIndexResponse,
  type MemoryIndexSourceProjection,
} from "./memoryIndex.js";
import { MAX_MEMORY_DOCUMENT_BYTES } from "./memoryRead.js";
import {
  MISSING_MEMORY_HASH,
  memoryBufferHash,
  memoryContentHash,
} from "./memoryScope.js";

/**
 * User-level MEMORY.md index.
 *
 * The document is an index, never a copy: it references PROJECT_MEMORY.md
 * entries by Workspace, Host and entry id, without carrying their body text.
 * Reads are limited to the caller's enabled Hosts with currently verified
 * Workspace mappings. Writes go to a single Gateway-owned file under
 * CODEX_HUB_DATA, never to a workspace checkout and never to a user home.
 */

export const USER_MEMORY_INDEX_FILENAME = "MEMORY.md";
export const USER_MEMORY_INDEX_ROOT = "memory/users";

export const USER_MEMORY_INDEX_LIMITS = {
  maxBytes: MAX_MEMORY_DOCUMENT_BYTES,
  maxLines: 200,
} as const;

export const USER_MEMORY_HISTORY_DIRNAME = "history";
export const USER_MEMORY_HISTORY_LIMIT = 10;

const SNAPSHOT_ID_PATTERN = /^v1-([a-f0-9]{16})-(\d{13})\.md$/;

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

function textCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function clip(value: string, maximum: number): string {
  const single = value.replace(/\s+/g, " ").trim();
  if (single.length <= maximum) return single;
  return `${single.slice(0, Math.max(0, maximum - 3))}...`;
}

function lineCount(text: string): number {
  if (text === "") return 0;
  return text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
}

function projectNameOf(
  source: MemoryIndexSourceProjection,
  projectNames: ReadonlyMap<string, string>,
): string | null {
  if (source.projectId === null) return null;
  return projectNames.get(source.projectId) ?? null;
}

function queryLabel(query: MemoryIndexQuery): string | null {
  const parts: string[] = [];
  if (query.projectId) parts.push(`project ${query.projectId}`);
  if (query.hostId) parts.push(`host ${query.hostId}`);
  if (query.provider) parts.push(`provider ${query.provider}`);
  if (query.q) parts.push(`keyword ${query.q}`);
  return parts.length > 0 ? parts.join(", ") : null;
}

interface MemoryIndexSection {
  workspaceId: string;
  projectName: string;
  lines: string[];
  entryCount: number;
}

function entryLine(entry: UserMemoryIndexEntryReference): string {
  const status =
    entry.status === "stale"
      ? entry.staleReason
        ? `stale (${clip(entry.staleReason, 120)})`
        : "stale"
      : "active";
  return [
    `  - ${entry.id}`,
    entry.date || "undated",
    clip(entry.title, 160),
    `applies-to ${clip(entry.appliesTo, 80)}`,
    status,
    entry.reference,
  ].join(" | ");
}

function sectionLines(
  source: MemoryIndexSourceProjection,
  projectName: string,
  entries: UserMemoryIndexEntryReference[],
): string[] {
  const lines = [
    `## ${clip(projectName, 120)} / ${clip(source.hostName, 120)} / ${source.workspaceId}`,
    `- Host: ${clip(source.hostName, 120)} (${source.hostId}, ${source.hostKind ?? "unknown"})`,
    `- Workspace: ${source.workspaceId} at ${clip(source.workspaceCwd, 240)}${
      source.branch ? ` (branch ${clip(source.branch, 80)})` : ""
    }`,
    "- Entries:",
  ];
  for (const entry of entries) lines.push(entryLine(entry));
  return lines;
}

function assembleMarkdown(
  header: string[],
  sections: MemoryIndexSection[],
  footer: string | null,
): string {
  const lines = [...header];
  if (sections.length === 0) {
    lines.push("");
    lines.push("_No verified PROJECT_MEMORY.md entries._");
  }
  for (const section of sections) {
    lines.push("");
    lines.push(...section.lines);
  }
  if (footer) {
    lines.push("");
    lines.push(footer);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Pure projection of a read-only memory index into a deterministic Markdown
 * document. Ordering, clipping and truncation depend only on the input index,
 * so the same verified memory content produces the same hash.
 */
export function buildUserMemoryIndex(input: {
  index: MemoryIndexResponse;
  projectNames: ReadonlyMap<string, string>;
}): UserMemoryIndexPreview {
  const { index, projectNames } = input;
  const sourcesById = new Map(index.sources.map((source) => [source.workspaceId, source]));
  const groups = new Map<string, { source: MemoryIndexSourceProjection; entries: MemoryIndexEntryProjection[] }>();

  for (const entry of index.entries) {
    const source = sourcesById.get(entry.workspaceId);
    // A skipped source may still carry a stale entry projection from an older
    // index; it must never become a reference in the user document.
    if (!source || source.status === "skipped") continue;
    const group = groups.get(source.workspaceId);
    if (group) {
      group.entries.push(entry);
    } else {
      groups.set(source.workspaceId, { source, entries: [entry] });
    }
  }

  const ordered = [...groups.values()].sort((left, right) => {
    const leftName = projectNameOf(left.source, projectNames) ?? left.source.projectId ?? "";
    const rightName = projectNameOf(right.source, projectNames) ?? right.source.projectId ?? "";
    return (
      textCompare(leftName, rightName) ||
      textCompare(left.source.hostName, right.source.hostName) ||
      textCompare(left.source.workspaceId, right.source.workspaceId)
    );
  });

  const entries: UserMemoryIndexEntryReference[] = [];
  for (const group of ordered) {
    group.entries.sort((left, right) => {
      return (
        textCompare(right.date, left.date) ||
        textCompare(left.title, right.title) ||
        textCompare(left.id, right.id)
      );
    });
    const projectName = projectNameOf(group.source, projectNames);
    for (const entry of group.entries) {
      entries.push({
        id: entry.id,
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        projectName,
        hostId: entry.hostId,
        hostName: entry.hostName,
        workspaceCwd: entry.workspaceCwd,
        branch: group.source.branch,
        title: entry.title,
        source: entry.source,
        date: entry.date,
        appliesTo: entry.appliesTo,
        status: entry.status,
        staleReason: entry.staleReason,
        line: entry.line,
        reference: `workspace:${entry.workspaceId}/PROJECT_MEMORY.md#L${entry.line}`,
      });
    }
  }

  const sections: MemoryIndexSection[] = ordered.map((group) => {
    const projectName = projectNameOf(group.source, projectNames) ?? "Unassigned";
    const references = entries.filter((entry) => entry.workspaceId === group.source.workspaceId);
    return {
      workspaceId: group.source.workspaceId,
      projectName,
      lines: sectionLines(group.source, projectName, references),
      entryCount: references.length,
    };
  });

  const readable = index.sources.filter((source) => source.status !== "skipped");
  const excluded = index.sources
    .filter((source) => source.status === "skipped")
    .map((source) => ({
      workspaceId: source.workspaceId,
      hostId: source.hostId,
      status: source.status,
      skipReason: source.skipReason,
    }));

  const totalEntries = sections.reduce((total, section) => total + section.entryCount, 0);
  const header = [
    "# MEMORY",
    "",
    "<!-- codex-hub:user-memory-index -->",
    "Index of PROJECT_MEMORY.md entries across verified Workspaces. Entry bodies are not copied here.",
    "",
    "- source: memory-cross-project-index-v1",
    `- workspaces: ${readable.length} verified, ${excluded.length} excluded`,
    `- entries: ${totalEntries}`,
  ];
  const filter = queryLabel(index.query);
  if (filter) header.push(`- filter: ${filter}`);
  if (index.totals.errors > 0) header.push(`- unreadable: ${index.totals.errors}`);
  if (index.totals.truncated) header.push("- source-truncated: true");

  let markdown = "";
  let selected = 0;
  let omittedEntries = 0;
  for (let count = sections.length; count >= 0; count -= 1) {
    const included = sections.slice(0, count);
    const dropped = sections.slice(count);
    const omitted = dropped.reduce((total, section) => total + section.entryCount, 0);
    const footer =
      dropped.length > 0
        ? `_Truncated: ${omitted} of ${totalEntries} entries in ${dropped.length} Workspace(s) omitted to stay within ${USER_MEMORY_INDEX_LIMITS.maxLines} lines and ${USER_MEMORY_INDEX_LIMITS.maxBytes} bytes._`
        : null;
    const candidate = assembleMarkdown(header, included, footer);
    if (
      Buffer.byteLength(candidate, "utf8") <= USER_MEMORY_INDEX_LIMITS.maxBytes &&
      lineCount(candidate) <= USER_MEMORY_INDEX_LIMITS.maxLines
    ) {
      markdown = candidate;
      selected = count;
      omittedEntries = omitted;
      break;
    }
  }
  if (markdown === "") {
    markdown = `${header.join("\n")}\n`;
    selected = 0;
    omittedEntries = totalEntries;
  }

  const includedEntries = sections
    .slice(0, selected)
    .reduce((total, section) => total + section.entryCount, 0);

  return {
    version: "user-memory-index-v1",
    generatedFrom: {
      source: "memory-cross-project-index-v1",
      computedAt: index.computedAt,
      query: index.query,
      workspaces: readable.map((source) => ({
        workspaceId: source.workspaceId,
        projectId: source.projectId,
        projectName: projectNameOf(source, projectNames),
        hostId: source.hostId,
        hostName: source.hostName,
        hostKind: source.hostKind,
        workspaceCwd: source.workspaceCwd,
        branch: source.branch,
        status: source.status,
        entryCount: source.entryCount,
      })),
      excluded,
      totals: index.totals,
    },
    entries: entries.filter((entry) => sections.slice(0, selected).some((section) => section.workspaceId === entry.workspaceId)),
    markdown,
    hash: memoryContentHash(markdown),
    stats: {
      bytes: Buffer.byteLength(markdown, "utf8"),
      lines: lineCount(markdown),
      entries: includedEntries,
      totalEntries,
      omittedEntries,
      workspaces: selected,
      totalWorkspaces: sections.length,
      truncated: omittedEntries > 0 || index.totals.truncated,
    },
    limits: { ...USER_MEMORY_INDEX_LIMITS },
    boundaries: {
      userOnly: true,
      enabledHostsOnly: true,
      verifiedWorkspacesOnly: true,
      userHomeReads: false,
      arbitraryDirectoryTraversal: false,
      projectCheckoutWrites: false,
      documentBodyCopied: false,
      providerCalls: false,
    },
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

function inspectDirectorySafety(dataDir: string, userId: string): "missing" | "safe" | "unsafe" {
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

interface CurrentDocument {
  present: boolean;
  hash: string;
  bytes: number | null;
  data: Buffer | null;
}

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

function logUserMemoryWriteFailure(operation: string, reason: string): void {
  try {
    process.stderr.write(`[user-memory-index] ${JSON.stringify({ operation, reason })}\n`);
  } catch {
    /* diagnostics are best-effort */
  }
}

async function acquireInProcessLock(key: string): Promise<() => void> {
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
async function acquireFileLock(directory: string, runtime: UserMemoryIndexRuntime): Promise<() => void> {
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
function ensureUserMemoryDirectory(dataDir: string, userId: string): string {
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

function readTarget(target: string): CurrentDocument {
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

function writeAtomicFile(target: string, content: string | Buffer): void {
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

function assertBaselineHash(value: string): void {
  if (value === MISSING_MEMORY_HASH || /^[a-f0-9]{64}$/.test(value)) return;
  throw new UserMemoryIndexError(
    "invalid_baseline",
    'baselineHash must be the diff-intent baseline hash or "missing"',
  );
}

export function userMemoryHistoryDirectory(dataDir: string, userId: string): string {
  return path.join(userMemoryIndexDirectory(dataDir, userId), USER_MEMORY_HISTORY_DIRNAME);
}

function snapshotIdFor(hash: string, replacedAt: number): string {
  return `v1-${hash.slice(0, 16)}-${String(replacedAt).padStart(13, "0")}.md`;
}

function parseSnapshotId(
  id: string,
): { hashPrefix: string; replacedAt: number } | null {
  const match = SNAPSHOT_ID_PATTERN.exec(id);
  if (!match) return null;
  const replacedAt = Number(match[2]);
  if (!Number.isSafeInteger(replacedAt) || replacedAt <= 0) return null;
  return { hashPrefix: match[1]!, replacedAt };
}

function inspectHistoryDirectorySafety(scopeDir: string): "missing" | "safe" | "unsafe" {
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

/**
 * Create the snapshot directory beside MEMORY.md. Snapshots never leave this
 * user's scope, and the resolved path must stay a real directory inside it.
 */
function ensureHistoryDirectory(scopeDir: string): string {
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

function snapshotFiles(historyDir: string): SnapshotFile[] {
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
function archiveSnapshot(
  historyDir: string,
  data: Buffer,
  hash: string,
  replacedAt: number,
): UserMemoryIndexHistorySnapshot {
  let timestamp = replacedAt;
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
function pruneHistory(historyDir: string): number {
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

function historySnapshotCount(scopeDir: string): number {
  if (inspectHistoryDirectorySafety(scopeDir) !== "safe") return 0;
  return snapshotFiles(path.join(scopeDir, USER_MEMORY_HISTORY_DIRNAME)).length;
}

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
      if (current.present && current.data) {
        const archived = archiveSnapshot(history, current.data, current.hash, Date.now());
        archivedSnapshotId = archived.id;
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
