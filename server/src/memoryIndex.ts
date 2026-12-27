import fs from "node:fs";
import type { HostPathSemantics } from "./contracts.js";
import type { HostConfig } from "./db.js";
import { isHostPathWithinScope, normalizeHostAbsolutePath } from "./hostPath.js";
import {
  MAX_MEMORY_DOCUMENT_BYTES,
  MemoryReadError,
  readWorkspaceMemoryDocuments,
  type MemoryReadRuntime,
} from "./memoryRead.js";
import { parseProjectMemory, type MemoryEntry } from "./memoryScope.js";
import { runRemoteAsync } from "./rpc/host-connection.js";

export type MemorySourceFile = "PROJECT_MEMORY.md" | "AGENTS.md" | "CLAUDE.md";
const INSTRUCTION_DOCS: readonly MemorySourceFile[] = ["AGENTS.md", "CLAUDE.md"];

/**
 * Read-only cross-project projection of PROJECT_MEMORY.md entries alongside
 * read-only instruction headings/rules from AGENTS.md and CLAUDE.md.
 *
 * The index never resolves a user home directory, never walks arbitrary
 * directories, and never copies full document text into a response. Each
 * candidate Workspace must already belong to the requesting user and carry a
 * current verified PathMapping on an enabled Host; everything else is skipped
 * or reported as an error instead of being treated as empty memory.
 */

export const MEMORY_INDEX_LIMITS = {
  maxWorkspaces: 32,
  maxEntriesPerWorkspace: 40,
  maxEntries: 120,
  maxSummaryChars: 200,
  maxKeywordChars: 100,
  maxIdChars: 100,
  maxProviderChars: 40,
} as const;

export class MemoryIndexQueryError extends Error {
  readonly status = 400;
  readonly code = "validation_failed";

  constructor(message: string) {
    super(message);
    this.name = "MemoryIndexQueryError";
  }
}

export type MemoryIndexSkipReason =
  | "cross_user"
  | "host_missing"
  | "host_disabled"
  | "path_unverified"
  | "platform_unsupported";

export interface MemoryIndexWorkspaceInput {
  id: string;
  userId: string;
  projectId: string | null;
  hostId: string;
  cwd: string;
  branch: string | null;
}

export interface MemoryIndexHostInput {
  id: string;
  userId: string;
  config: HostConfig;
}

export interface MemoryIndexMappingInput {
  state: string;
  hostRoot: string | null;
  platform: string;
  caseSensitivity: string;
  homePath: string | null;
}

export interface MemoryIndexWorkspacePlan {
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  hostKind: HostConfig["kind"] | null;
  hostProviders: string[];
  hostConfig: HostConfig | null;
  workspaceCwd: string;
  branch: string | null;
  root: string | null;
  semantics: HostPathSemantics | null;
  skipReason: MemoryIndexSkipReason | null;
  skipDetail: string | null;
}

function controlCharacters(value: string): boolean {
  return /[\u0000-\u001f]/.test(value);
}

function supportedKind(kind: HostConfig["kind"]): boolean {
  return kind === "local" || kind === "ssh";
}

/**
 * Decide, without touching any file, which Workspaces may be read. A mapping
 * must still be `verified`; unknown path semantics are not guessed.
 */
export function planMemoryIndexWorkspaces(
  userId: string,
  workspaces: MemoryIndexWorkspaceInput[],
  hosts: MemoryIndexHostInput[],
  mappingFor: (workspaceId: string) => MemoryIndexMappingInput | null,
): MemoryIndexWorkspacePlan[] {
  const hostsById = new Map(hosts.map((host) => [host.id, host]));
  return workspaces.map((workspace) => {
    const host = hostsById.get(workspace.hostId);
    const mapping = mappingFor(workspace.id);
    const base: MemoryIndexWorkspacePlan = {
      workspaceId: workspace.id,
      projectId: workspace.projectId,
      hostId: workspace.hostId,
      hostName: host?.config.name ?? workspace.hostId,
      hostKind: host?.config.kind ?? null,
      hostProviders: Array.isArray(host?.config.providers)
        ? host!.config.providers!.filter((entry) => typeof entry === "string")
        : [],
      hostConfig: host?.config ?? null,
      workspaceCwd: workspace.cwd,
      branch: workspace.branch,
      root: null,
      semantics: null,
      skipReason: null,
      skipDetail: null,
    };

    if (workspace.userId !== userId || (host && host.userId !== userId)) {
      return {
        ...base,
        skipReason: "cross_user",
        skipDetail: "workspace or host belongs to another user",
      };
    }
    if (!host) {
      return { ...base, skipReason: "host_missing", skipDetail: "host is not registered" };
    }
    if (host.config.enabled === false) {
      return { ...base, skipReason: "host_disabled", skipDetail: "host is disabled" };
    }
    if (!supportedKind(host.config.kind)) {
      return {
        ...base,
        skipReason: "platform_unsupported",
        skipDetail: `${host.config.kind} hosts do not support verified Markdown memory reads yet`,
      };
    }
    if (
      !mapping ||
      mapping.state !== "verified" ||
      !mapping.hostRoot ||
      mapping.hostRoot.trim() === "" ||
      controlCharacters(mapping.hostRoot)
    ) {
      return {
        ...base,
        skipReason: "path_unverified",
        skipDetail: "workspace root has not been verified on this Host",
      };
    }
    if (
      (mapping.platform !== "posix" && mapping.platform !== "win32") ||
      (mapping.caseSensitivity !== "sensitive" && mapping.caseSensitivity !== "insensitive")
    ) {
      return {
        ...base,
        skipReason: "platform_unsupported",
        skipDetail: "host path semantics are not specific enough for scope checks",
      };
    }
    return {
      ...base,
      root: mapping.hostRoot,
      semantics: {
        platform: mapping.platform as HostPathSemantics["platform"],
        caseSensitivity: mapping.caseSensitivity as HostPathSemantics["caseSensitivity"],
        homePath: mapping.homePath,
      },
    };
  });
}

/**
 * Return a short, single-paragraph summary for one `##` entry, starting after
 * its heading and excluding the provenance bullets. The whole document text is
 * never returned to a caller.
 */
export function projectMemoryEntrySummary(markdown: string, line: number): string {
  const lines = markdown.split(/\r?\n/);
  const parts: string[] = [];
  let inFence = false;
  for (let index = line; index < lines.length; index += 1) {
    const text = lines[index] ?? "";
    if (/^\s*(```|~~~)/.test(text)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^##(?!#)/.test(text)) break;
    if (/^\s*[-*]\s+[A-Za-z][A-Za-z _-]*\s*:/i.test(text)) continue;
    parts.push(text);
  }
  const summary = parts.join(" ").replace(/\s+/g, " ").trim();
  return summary.slice(0, MEMORY_INDEX_LIMITS.maxSummaryChars);
}

export type MemoryIndexScanStatus = "ok" | "empty" | "error" | "skipped";

export interface MemoryIndexScannedEntry extends MemoryEntry {
  summary: string;
  sourceFile?: MemorySourceFile;
}

export interface MemoryIndexScan {
  plan: MemoryIndexWorkspacePlan;
  status: MemoryIndexScanStatus;
  skipReason: MemoryIndexSkipReason | null;
  errorCode: string | null;
  error: string | null;
  document: {
    status: "present" | "missing" | "error";
    bytes: number | null;
    truncated: boolean;
    entryCount: number;
    diagnosticCount: number;
  } | null;
  entries: MemoryIndexScannedEntry[];
  truncated: boolean;
}

const SSH_INSTRUCTION_SCRIPT = `
set -e
root=$1
shift
[ -d "$root" ] || exit 3
cd "$root"
for rel in "$@"; do
  if [ -L "$rel" ] || [ ! -f "$rel" ] || [ ! -r "$rel" ]; then
    printf '@@INSTR:%s:missing\\n' "$rel"
    continue
  fi
  printf '@@INSTR:%s:present\\n' "$rel"
  dd if="$rel" bs=1 count=${MAX_MEMORY_DOCUMENT_BYTES} 2>/dev/null
  printf '\\n@@INSTREND:%s\\n' "$rel"
done
`;

function readLocalInstructionDoc(
  root: string,
  fileName: MemorySourceFile,
  semantics: HostPathSemantics,
): string | null {
  try {
    const sep = semantics.platform === "win32" ? "\\" : "/";
    const candidate = `${root.replace(/[\\/]+$/, "")}${sep}${fileName}`;
    const lstat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return null;
    const canonical =
      typeof fs.realpathSync.native === "function"
        ? fs.realpathSync.native(candidate)
        : fs.realpathSync(candidate);
    normalizeHostAbsolutePath(canonical, semantics);
    if (!isHostPathWithinScope(root, canonical, semantics)) return null;
    const fd = fs.openSync(canonical, "r");
    try {
      const buf = Buffer.alloc(MAX_MEMORY_DOCUMENT_BYTES);
      const read = fs.readSync(fd, buf, 0, MAX_MEMORY_DOCUMENT_BYTES, 0);
      return buf.subarray(0, read).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

async function readInstructionDocsForPlan(
  plan: MemoryIndexWorkspacePlan,
  runtime: MemoryReadRuntime,
): Promise<Array<{ file: MemorySourceFile; text: string }>> {
  const out: Array<{ file: MemorySourceFile; text: string }> = [];
  if (plan.hostConfig?.kind === "local" && plan.root && plan.semantics) {
    for (const file of INSTRUCTION_DOCS) {
      const text = readLocalInstructionDoc(plan.root, file, plan.semantics);
      if (text && text.trim()) out.push({ file, text });
    }
    return out;
  }
  if (plan.hostConfig?.kind === "ssh" && plan.root) {
    try {
      const run = runtime.runRemoteAsync ?? runRemoteAsync;
      const result = await run(
        plan.hostConfig,
        ["sh", "-c", SSH_INSTRUCTION_SCRIPT, "sh", plan.root, ...INSTRUCTION_DOCS],
        15_000,
        10,
      );
      if (!result.ok || !result.stdout) return out;
      for (const file of INSTRUCTION_DOCS) {
        const startMarker = `@@INSTR:${file}:present\n`;
        const startIdx = result.stdout.indexOf(startMarker);
        if (startIdx < 0) continue;
        const bodyStart = startIdx + startMarker.length;
        const endIdx = result.stdout.indexOf(`@@INSTREND:${file}`, bodyStart);
        if (endIdx < bodyStart) continue;
        const text = result.stdout.slice(bodyStart, endIdx).trim();
        if (text) out.push({ file, text });
      }
    } catch {
      /* instruction files are supplemental and fail soft */
    }
  }
  return out;
}

export function parseInstructionDocumentEntries(
  markdown: string,
  sourceFile: MemorySourceFile,
  maxEntries: number,
): { entries: MemoryIndexScannedEntry[]; truncated: boolean } {
  if (maxEntries <= 0) return { entries: [], truncated: true };
  const lines = markdown.split(/\r?\n/);
  const headings: Array<{ line: number; title: string; level: number }> = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,2})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (!match?.[2]) continue;
    const title = match[2].trim().slice(0, 180);
    if (!title) continue;
    headings.push({ line: i + 1, title, level: match[1]!.length });
  }
  const hasH2 = headings.some((h) => h.level === 2);
  const selected = hasH2 ? headings.filter((h) => h.level === 2) : headings;
  const keyPrefix = sourceFile.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  const entries: MemoryIndexScannedEntry[] = [];
  let truncated = false;
  for (let idx = 0; idx < selected.length; idx += 1) {
    if (entries.length >= maxEntries) {
      truncated = true;
      break;
    }
    const heading = selected[idx]!;
    const endLine = selected[idx + 1]?.line ?? lines.length + 1;
    const parts: string[] = [];
    let fence = false;
    for (let li = heading.line; li < endLine - 1; li += 1) {
      const text = (lines[li] ?? "").trim();
      if (/^(```|~~~)/.test(text)) {
        fence = !fence;
        continue;
      }
      if (!fence && text && !text.startsWith("#")) parts.push(text);
    }
    const summary = parts.join(" ").replace(/\s+/g, " ").trim().slice(0, MEMORY_INDEX_LIMITS.maxSummaryChars);
    entries.push({
      id: `${keyPrefix}:${idx + 1}`,
      title: heading.title,
      source: sourceFile,
      sourceFile,
      date: "",
      appliesTo: sourceFile,
      status: "active",
      staleReason: null,
      summary,
      line: heading.line,
    });
  }
  return { entries, truncated };
}

export async function scanMemoryIndexWorkspaces(
  plans: MemoryIndexWorkspacePlan[],
  runtime: MemoryReadRuntime = {},
): Promise<MemoryIndexScan[]> {
  const scans: MemoryIndexScan[] = [];
  for (const plan of plans) {
    if (plan.skipReason) {
      scans.push({
        plan,
        status: "skipped",
        skipReason: plan.skipReason,
        errorCode: null,
        error: null,
        document: null,
        entries: [],
        truncated: false,
      });
      continue;
    }
    try {
      const reads = await readWorkspaceMemoryDocuments(
        plan.hostConfig!,
        {
          workspaceId: plan.workspaceId,
          root: plan.root ?? "",
          semantics: plan.semantics!,
        },
        runtime,
        ["PROJECT_MEMORY.md"],
      );
      const read = reads[0];
      if (!read || read.status === "error" || read.status === "unsupported") {
        scans.push({
          plan,
          status: "error",
          skipReason: null,
          errorCode: read?.status === "unsupported" ? "platform_unsupported" : "read_failed",
          error: read?.error ?? "memory document was not read",
          document: null,
          entries: [],
          truncated: false,
        });
        continue;
      }
      const pmEntries: MemoryIndexScannedEntry[] = [];
      let docMeta: MemoryIndexScan["document"];
      let truncated = false;
      if (read.status === "missing" || read.text === null) {
        docMeta = {
          status: "missing",
          bytes: null,
          truncated: false,
          entryCount: 0,
          diagnosticCount: 0,
        };
      } else {
        const text = read.text;
        const parsed = parseProjectMemory(text);
        for (const entry of parsed.entries.slice(0, MEMORY_INDEX_LIMITS.maxEntriesPerWorkspace)) {
          pmEntries.push({
            ...entry,
            sourceFile: "PROJECT_MEMORY.md",
            summary: projectMemoryEntrySummary(text, entry.line),
          });
        }
        truncated = parsed.truncated || parsed.entries.length > pmEntries.length;
        docMeta = {
          status: "present",
          bytes: read.bytes,
          truncated: read.truncated,
          entryCount: parsed.entries.length,
          diagnosticCount: parsed.diagnostics.length,
        };
      }

      const entries: MemoryIndexScannedEntry[] = [...pmEntries];
      const instructionDocs = await readInstructionDocsForPlan(plan, runtime);
      for (const doc of instructionDocs) {
        const remaining = MEMORY_INDEX_LIMITS.maxEntriesPerWorkspace - entries.length;
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        const parsedInstr = parseInstructionDocumentEntries(doc.text, doc.file, remaining);
        entries.push(...parsedInstr.entries);
        if (parsedInstr.truncated) truncated = true;
      }

      scans.push({
        plan,
        status: entries.length > 0 ? "ok" : "empty",
        skipReason: null,
        errorCode: null,
        error: null,
        document: docMeta,
        entries,
        truncated,
      });
    } catch (error) {
      // One unreadable Workspace must not hide the rest of the index. Only the
      // adapter's classified errors carry their own code; anything else is a
      // generic per-Workspace failure rather than an empty result.
      scans.push({
        plan,
        status: "error",
        skipReason: null,
        errorCode: error instanceof MemoryReadError ? error.code : "scan_failed",
        error:
          error instanceof MemoryReadError
            ? error.message
            : "memory scan failed for this workspace",
        document: null,
        entries: [],
        truncated: false,
      });
      continue;
    }
  }
  return scans;
}

export interface MemoryIndexQuery {
  projectId: string | null;
  hostId: string | null;
  provider: string | null;
  q: string | null;
  limit: number;
}

function boundedQueryValue(value: unknown, maximum: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > maximum) {
    throw new MemoryIndexQueryError(`${field} must be at most ${maximum} characters`);
  }
  if (controlCharacters(text)) {
    throw new MemoryIndexQueryError(`${field} must not contain control characters`);
  }
  return text;
}

export function parseMemoryIndexQuery(raw: Record<string, unknown>): MemoryIndexQuery {
  const projectId = boundedQueryValue(raw.projectId, MEMORY_INDEX_LIMITS.maxIdChars, "projectId");
  const hostId = boundedQueryValue(raw.hostId, MEMORY_INDEX_LIMITS.maxIdChars, "hostId");
  const provider = boundedQueryValue(
    raw.provider,
    MEMORY_INDEX_LIMITS.maxProviderChars,
    "provider",
  );
  const q = boundedQueryValue(raw.q, MEMORY_INDEX_LIMITS.maxKeywordChars, "q");
  let limit: number = MEMORY_INDEX_LIMITS.maxEntries;
  if (raw.limit !== undefined && raw.limit !== null && String(raw.limit).trim() !== "") {
    const parsed = Number(raw.limit);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new MemoryIndexQueryError("limit must be a positive integer");
    }
    limit = Math.min(parsed, MEMORY_INDEX_LIMITS.maxEntries);
  }
  return { projectId, hostId, provider: provider?.toLowerCase() ?? null, q, limit };
}

export interface MemoryIndexEntryProjection {
  id: string;
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  workspaceCwd: string;
  title: string;
  source: string;
  sourceFile?: MemorySourceFile;
  date: string;
  appliesTo: string;
  status: "active" | "stale";
  staleReason: string | null;
  summary: string;
  line: number;
}

export interface MemoryIndexSourceProjection {
  workspaceId: string;
  projectId: string | null;
  hostId: string;
  hostName: string;
  hostKind: HostConfig["kind"] | null;
  hostProviders: string[];
  workspaceCwd: string;
  branch: string | null;
  status: MemoryIndexScanStatus;
  skipReason: MemoryIndexSkipReason | null;
  skipDetail: string | null;
  errorCode: string | null;
  error: string | null;
  document: MemoryIndexScan["document"];
  entryCount: number;
  truncated: boolean;
}

export interface MemoryIndexResponse {
  revision: "memory-cross-project-index-v1";
  readOnly: true;
  writeAuthority: "none";
  automaticWrite: false;
  computedAt: number;
  query: MemoryIndexQuery;
  limits: typeof MEMORY_INDEX_LIMITS & { maxDocumentBytes: number };
  boundaries: {
    userOnly: true;
    enabledHostsOnly: true;
    verifiedWorkspacesOnly: true;
    userHomeReads: false;
    arbitraryDirectoryTraversal: false;
    documentFullText: false;
    fileWrites: false;
    providerCalls: false;
  };
  sources: MemoryIndexSourceProjection[];
  entries: MemoryIndexEntryProjection[];
  totals: {
    workspacesPlanned: number;
    workspacesScanned: number;
    skipped: number;
    errors: number;
    entriesMatched: number;
    entriesReturned: number;
    truncated: boolean;
  };
}

function providerMatches(plan: MemoryIndexWorkspacePlan, provider: string): boolean {
  if (plan.hostProviders.some((entry) => entry.toLowerCase() === provider)) return true;
  return plan.hostKind?.toLowerCase() === provider;
}

function entryMatches(entry: MemoryIndexScannedEntry, keyword: string): boolean {
  const haystack = `${entry.title}\n${entry.source}\n${entry.appliesTo}\n${entry.summary}`;
  return haystack.toLowerCase().includes(keyword);
}

export function buildMemoryIndexResponse(input: {
  query: MemoryIndexQuery;
  scans: MemoryIndexScan[];
  computedAt?: number;
  workspaceTruncated?: boolean;
}): MemoryIndexResponse {
  const { query } = input;
  const sources: MemoryIndexSourceProjection[] = [];
  const entries: MemoryIndexEntryProjection[] = [];
  let workspacesScanned = 0;
  let truncated = false;
  const keyword = query.q === null ? null : query.q.toLowerCase();

  for (const scan of input.scans) {
    if (scan.status !== "skipped") workspacesScanned += 1;
    const flat = scan.entries.filter((entry) => {
      if (query.projectId && scan.plan.projectId !== query.projectId) return false;
      if (query.hostId && scan.plan.hostId !== query.hostId) return false;
      if (query.provider && !providerMatches(scan.plan, query.provider)) return false;
      if (keyword && !entryMatches(entry, keyword)) return false;
      return true;
    });

    sources.push({
      workspaceId: scan.plan.workspaceId,
      projectId: scan.plan.projectId,
      hostId: scan.plan.hostId,
      hostName: scan.plan.hostName,
      hostKind: scan.plan.hostKind,
      hostProviders: scan.plan.hostProviders,
      workspaceCwd: scan.plan.workspaceCwd,
      branch: scan.plan.branch,
      status: scan.status,
      skipReason: scan.skipReason,
      skipDetail: scan.plan.skipDetail,
      errorCode: scan.errorCode,
      error: scan.error,
      document: scan.document,
      entryCount: flat.length,
      truncated: scan.truncated,
    });

    for (const entry of flat) {
      if (entries.length >= query.limit) {
        truncated = true;
        break;
      }
      entries.push({
        id: `${scan.plan.workspaceId}:${entry.id}`,
        workspaceId: scan.plan.workspaceId,
        projectId: scan.plan.projectId,
        hostId: scan.plan.hostId,
        hostName: scan.plan.hostName,
        workspaceCwd: scan.plan.workspaceCwd,
        title: entry.title,
        source: entry.source,
        sourceFile: entry.sourceFile ?? "PROJECT_MEMORY.md",
        date: entry.date,
        appliesTo: entry.appliesTo,
        status: entry.status,
        staleReason: entry.staleReason,
        summary: entry.summary,
        line: entry.line,
      });
    }
  }

  const entriesMatched = sources.reduce((total, source) => total + source.entryCount, 0);
  const skipped = sources.filter((source) => source.status === "skipped").length;
  const errors = sources.filter((source) => source.status === "error").length;

  return {
    revision: "memory-cross-project-index-v1",
    readOnly: true,
    writeAuthority: "none",
    automaticWrite: false,
    computedAt: input.computedAt ?? Date.now(),
    query,
    limits: { ...MEMORY_INDEX_LIMITS, maxDocumentBytes: MAX_MEMORY_DOCUMENT_BYTES },
    boundaries: {
      userOnly: true,
      enabledHostsOnly: true,
      verifiedWorkspacesOnly: true,
      userHomeReads: false,
      arbitraryDirectoryTraversal: false,
      documentFullText: false,
      fileWrites: false,
      providerCalls: false,
    },
    sources,
    entries,
    totals: {
      workspacesPlanned: sources.length,
      workspacesScanned,
      skipped,
      errors,
      entriesMatched,
      entriesReturned: entries.length,
      truncated:
        truncated || input.workspaceTruncated === true || sources.some((source) => source.truncated),
    },
  };
}
