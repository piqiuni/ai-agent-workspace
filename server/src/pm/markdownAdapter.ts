import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertFencedPath, atomicWriteFile, McpSkillsError, readBoundedFile } from "../mcpSkills/fsFence.js";
import {
  appendCommentToMarkdown,
  extractDodChecklist,
  isKnownWorkItemPriority,
  isKnownWorkItemStatus,
  isKnownWorkItemType,
  parseIssueMarkdown,
  patchIssueMarkdown,
  serializeIssueMarkdown,
  validateIsoDate,
  WorkItemRevisionConflictError,
  type IssueFrontmatter,
} from "./frontmatter.js";
import { buildPhaseSummaries, parseRoadmapPhases } from "./roadmapParser.js";
import type {
  PhaseSummary,
  ProjectTrackerAdapter,
  WorkItem,
  WorkItemFilter,
  WorkItemInput,
  WorkItemPatch,
} from "./types.js";

const MAX_ISSUE_BYTES = 256 * 1024;
const MAX_ISSUES_IN_DIR = 500;
const MAX_OKR_FILES = 200;
const MAX_REVISION_DETAIL_BYTES = 48 * 1024;
const ISSUE_FILE_MODE = 0o644;

export interface MarkdownTrackerOptions {
  mdRoot?: string;
  issuesPath?: string;
  roadmapPath?: string;
  knownKeyResultRefs?: ReadonlySet<string>;
}

interface StoredIssueRecord {
  filePath: string;
  raw: string;
  digest: string;
  mtimeMs: number;
  meta: IssueFrontmatter;
  body: string;
  item: WorkItem;
}

interface RevisionRead {
  content: string;
  digest: string;
  updatedAt: number;
}

export function digestIssueMarkdown(content: string): string {
  return `sha256:${crypto.createHash("sha256").update(content, "utf8").digest("hex")}`;
}

export function slugifyWorkItemTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return ascii || "item";
}

function numericIssuePart(id: string): number {
  const match = /(\d+)$/.exec(id.trim());
  return match ? Number.parseInt(match[1]!, 10) : 0;
}

function formatIssueId(num: number): string {
  return `MD-${String(num).padStart(3, "0")}`;
}

function defaultBodyFor(input: WorkItemInput): string {
  const parts: string[] = [];
  if (input.body?.trim()) {
    parts.push(input.body.trim());
  } else {
    parts.push("## Goal\nDescribe the scope and boundaries for this work item.");
  }
  const hasDod = (input.dod ?? []).length > 0;
  const alreadyHasCheckboxes = /^\s*[-*]\s+\[[ xX]\]/m.test(parts.join("\n"));
  if (hasDod && !alreadyHasCheckboxes) {
    parts.push(
      `## Acceptance Criteria (DoD)\n${input.dod!.map((d) => `- [${d.checked ? "x" : " "}] ${d.text}`).join("\n")}`,
    );
  }
  return parts.join("\n\n");
}

function equalStringLists(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function equalDod(left: readonly { text: string; checked: boolean }[], right: readonly { text: string; checked: boolean }[]): boolean {
  return (
    left.length === right.length &&
    left.every(
      (value, index) =>
        value.text === right[index]?.text && value.checked === right[index]?.checked,
    )
  );
}

function redactDetailText(input: string): string {
  let text = input;
  const home = os.homedir();
  if (home && home.length > 2) text = text.split(home).join("~");
  text = text.replace(/gh[pousr]_[A-Za-z0-9_]{20,}/g, "[redacted-token]");
  text = text.replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]");
  text = text.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[redacted-private-key]",
  );
  text = text.replace(
    /\b((?:token|password|secret|api[_-]?key)\s*[:=]\s*)(["']?)[^\s"'`]+/gi,
    "$1[redacted]",
  );
  return text;
}

function boundedDetailText(input: string, limit: number): { text: string; truncated: boolean } {
  const redacted = redactDetailText(input);
  if (redacted.length <= limit) return { text: redacted, truncated: false };
  return { text: `${redacted.slice(0, limit)}\n[truncated]`, truncated: true };
}

function sanitizePatchDetails(patch: WorkItemPatch): { patch: WorkItemPatch; truncated: boolean } {
  let truncated = false;
  const output: WorkItemPatch = { ...patch };
  if (typeof output.body === "string") {
    const bounded = boundedDetailText(output.body, MAX_REVISION_DETAIL_BYTES / 2);
    output.body = bounded.text;
    truncated ||= bounded.truncated;
  }
  if (typeof output.title === "string") output.title = redactDetailText(output.title).slice(0, 4096);
  for (const key of ["ownerFiles", "dependsOn", "labels", "keyResultRefs"] as const) {
    const values = output[key];
    if (!values) continue;
    output[key] = values.map((value) => redactDetailText(value).slice(0, 4096));
  }
  return { patch: output, truncated };
}

function revisionConflict(
  patch: WorkItemPatch,
  current: RevisionRead | null,
): WorkItemRevisionConflictError {
  const sanitizedPatch = sanitizePatchDetails(patch);
  const currentContent = current
    ? boundedDetailText(current.content, MAX_REVISION_DETAIL_BYTES)
    : { text: null, truncated: false };
  return new WorkItemRevisionConflictError({
    expectedDigest: patch.expectedDigest ?? null,
    expectedUpdatedAt: patch.expectedUpdatedAt ?? null,
    currentDigest: current?.digest ?? null,
    currentUpdatedAt: current?.updatedAt ?? null,
    attemptedPatch: sanitizedPatch.patch,
    currentContent: currentContent.text,
    truncated: sanitizedPatch.truncated || currentContent.truncated,
  });
}

function validatePatchEnums(patch: WorkItemPatch): void {
  if (patch.status !== undefined && !isKnownWorkItemStatus(patch.status)) {
    throw new McpSkillsError(`Unknown WorkItem status: ${patch.status}`, 400, "validation_failed");
  }
  if (patch.type !== undefined && !isKnownWorkItemType(patch.type)) {
    throw new McpSkillsError(`Unknown WorkItem type: ${patch.type}`, 400, "validation_failed");
  }
  if (patch.priority !== undefined && !isKnownWorkItemPriority(patch.priority)) {
    throw new McpSkillsError(`Unknown WorkItem priority: ${patch.priority}`, 400, "validation_failed");
  }
  if (patch.title !== undefined && !patch.title.trim()) {
    throw new McpSkillsError("WorkItem title is required", 400, "validation_failed");
  }
  for (const [field, value] of [
    ["startDate", patch.startDate],
    ["dueDate", patch.dueDate],
  ] as const) {
    if (value !== undefined && value !== null && !validateIsoDate(value)) {
      throw new McpSkillsError(
        `${field} must be an ISO-8601 calendar date or instant`,
        400,
        "validation_failed",
      );
    }
  }
  if (
    patch.estimateMinutes !== undefined &&
    patch.estimateMinutes !== null &&
    (!Number.isSafeInteger(patch.estimateMinutes) || patch.estimateMinutes < 0)
  ) {
    throw new McpSkillsError(
      "estimateMinutes must be a non-negative integer or null",
      400,
      "validation_failed",
    );
  }
}

function krNativeId(reference: string): string | null {
  const clean = reference.trim();
  const bare = /^(KR-[A-Za-z0-9._-]+)$/.exec(clean);
  if (bare) return bare[1]!;
  if (!clean.startsWith("sovrel-ref:v1:")) return null;
  try {
    const tuple = JSON.parse(clean.slice("sovrel-ref:v1:".length)) as unknown;
    if (
      Array.isArray(tuple) &&
      tuple.length === 4 &&
      tuple[1] === "kr" &&
      typeof tuple[3] === "string" &&
      /^KR-[A-Za-z0-9._-]+$/.test(tuple[3])
    ) {
      return tuple[3];
    }
  } catch {
    return null;
  }
  return null;
}

function dependencyNativeId(reference: string): string | null {
  const clean = reference.trim();
  if (!clean.startsWith("sovrel-ref:v1:")) return null;
  try {
    const tuple = JSON.parse(clean.slice("sovrel-ref:v1:".length)) as unknown;
    if (
      Array.isArray(tuple) &&
      tuple.length === 4 &&
      tuple[1] === "work-item" &&
      typeof tuple[3] === "string"
    ) {
      return tuple[3];
    }
  } catch {
    return null;
  }
  return null;
}

function detectDependencyCycle(records: readonly StoredIssueRecord[], patchedRef: string, dependencies?: readonly string[]): void {
  const recordsByAlias = new Map<string, StoredIssueRecord>();
  for (const record of records) {
    recordsByAlias.set(record.item.ref.toLowerCase(), record);
    recordsByAlias.set(record.item.id.toLowerCase(), record);
    if (record.item.githubIssue) recordsByAlias.set(record.item.githubIssue.toLowerCase(), record);
  }
  const graph = new Map<StoredIssueRecord, string[]>();
  for (const record of records) {
    const isPatched = record.item.ref.toLowerCase() === patchedRef.toLowerCase() || record.item.id.toLowerCase() === patchedRef.toLowerCase();
    graph.set(record, isPatched && dependencies !== undefined ? [...dependencies] : [...record.meta.dependsOn]);
  }

  const visiting = new Set<StoredIssueRecord>();
  const visited = new Set<StoredIssueRecord>();
  const walk = (record: StoredIssueRecord): boolean => {
    if (visiting.has(record)) return true;
    if (visited.has(record)) return false;
    visiting.add(record);
    for (const dependency of graph.get(record) ?? []) {
      const key = dependency.trim().toLowerCase();
      const target =
        recordsByAlias.get(key) ??
        recordsByAlias.get((dependencyNativeId(dependency) ?? "").toLowerCase());
      if (target && walk(target)) return true;
    }
    visiting.delete(record);
    visited.add(record);
    return false;
  };

  if (records.some((record) => walk(record))) {
    throw new McpSkillsError("WorkItem dependency graph contains a cycle", 409, "dependency_cycle");
  }
}

function buildMeaningfulPatch(record: StoredIssueRecord, patch: WorkItemPatch): WorkItemPatch {
  const output: WorkItemPatch = {};
  if (patch.title !== undefined && patch.title.trim() !== record.meta.title) {
    output.title = patch.title.trim();
  }
  if (patch.type !== undefined && patch.type !== record.meta.type) output.type = patch.type;
  if (patch.phase !== undefined && patch.phase !== record.meta.phase) output.phase = patch.phase;
  if (patch.status !== undefined && patch.status !== record.meta.status) output.status = patch.status;
  if (patch.priority !== undefined && patch.priority !== record.meta.priority) {
    output.priority = patch.priority;
  }
  if (patch.ownerFiles !== undefined && !equalStringLists(patch.ownerFiles, record.meta.ownerFiles)) {
    output.ownerFiles = [...patch.ownerFiles];
  }
  if (patch.dependsOn !== undefined && !equalStringLists(patch.dependsOn, record.meta.dependsOn)) {
    output.dependsOn = [...patch.dependsOn];
  }
  if (patch.parentRef !== undefined && patch.parentRef !== record.meta.parentRef) {
    output.parentRef = patch.parentRef;
  }
  if (patch.githubIssue !== undefined && patch.githubIssue !== record.meta.githubIssue) {
    output.githubIssue = patch.githubIssue;
  }
  if (patch.labels !== undefined && !equalStringLists(patch.labels, record.meta.labels)) {
    output.labels = [...patch.labels];
  }
  if (patch.milestoneRef !== undefined && patch.milestoneRef !== record.meta.milestoneRef) {
    output.milestoneRef = patch.milestoneRef;
  }
  if (patch.keyResultRefs !== undefined && !equalStringLists(patch.keyResultRefs, record.meta.keyResultRefs)) {
    output.keyResultRefs = [...patch.keyResultRefs];
  }
  if (patch.startDate !== undefined && patch.startDate !== record.meta.startDate) {
    output.startDate = patch.startDate;
  }
  if (patch.dueDate !== undefined && patch.dueDate !== record.meta.dueDate) {
    output.dueDate = patch.dueDate;
  }
  if (patch.estimateMinutes !== undefined && patch.estimateMinutes !== record.meta.estimateMinutes) {
    output.estimateMinutes = patch.estimateMinutes;
  }
  if (patch.body !== undefined && patch.body !== record.body) output.body = patch.body;

  const currentDod = extractDodChecklist(record.body);
  if (patch.dod !== undefined && !equalDod(patch.dod, currentDod)) {
    output.dod = patch.dod.map((item) => ({ text: item.text, checked: item.checked }));
  } else if (typeof patch.dodIndex === "number" && typeof patch.dodChecked === "boolean") {
    if (patch.dodIndex < 0 || patch.dodIndex >= currentDod.length) {
      throw new McpSkillsError(
        `dodIndex ${patch.dodIndex} is outside the current DoD checklist`,
        400,
        "validation_failed",
      );
    }
    if (currentDod[patch.dodIndex]?.checked !== patch.dodChecked) {
      output.dodIndex = patch.dodIndex;
      output.dodChecked = patch.dodChecked;
    }
  }
  return output;
}

function nextMeta(meta: IssueFrontmatter, patch: WorkItemPatch): IssueFrontmatter {
  const next: IssueFrontmatter = { ...meta };
  if (patch.title !== undefined) next.title = patch.title.trim();
  if (patch.type !== undefined) next.type = patch.type;
  if (patch.phase !== undefined) next.phase = patch.phase;
  if (patch.status !== undefined) next.status = patch.status;
  if (patch.priority !== undefined) next.priority = patch.priority;
  if (patch.ownerFiles !== undefined) next.ownerFiles = [...patch.ownerFiles];
  if (patch.dependsOn !== undefined) next.dependsOn = [...patch.dependsOn];
  if (patch.parentRef !== undefined) next.parentRef = patch.parentRef;
  if (patch.githubIssue !== undefined) next.githubIssue = patch.githubIssue;
  if (patch.labels !== undefined) next.labels = [...patch.labels];
  if (patch.milestoneRef !== undefined) next.milestoneRef = patch.milestoneRef;
  if (patch.keyResultRefs !== undefined) next.keyResultRefs = [...patch.keyResultRefs];
  if (patch.startDate !== undefined) next.startDate = patch.startDate;
  if (patch.dueDate !== undefined) next.dueDate = patch.dueDate;
  if (patch.estimateMinutes !== undefined) next.estimateMinutes = patch.estimateMinutes;
  next.extra = { ...meta.extra };
  next.diagnostics = [...meta.diagnostics];
  return next;
}

export class MarkdownTrackerAdapter implements ProjectTrackerAdapter {
  readonly mode = "markdown" as const;
  private readonly repoRoot: string;
  private readonly mdRoot: string;
  private readonly issuesPath: string;
  private readonly roadmapPath: string;
  private readonly providedKnownKeyResults: ReadonlySet<string> | null;
  private knownKeyResultsCache: Set<string> | null = null;

  constructor(repoRoot: string, options: MarkdownTrackerOptions = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.mdRoot = options.mdRoot?.trim() || ".sovrel";
    this.issuesPath = options.issuesPath?.trim() || `${this.mdRoot}/issues`;
    this.roadmapPath = options.roadmapPath?.trim() || "docs/roadmap.md";
    this.providedKnownKeyResults = options.knownKeyResultRefs ?? null;
    // Fail fast on initialization if configured relative roots escape repoRoot.
    assertFencedPath(this.repoRoot, path.resolve(this.repoRoot, this.mdRoot));
    assertFencedPath(this.repoRoot, path.resolve(this.repoRoot, this.issuesPath));
    assertFencedPath(this.repoRoot, path.resolve(this.repoRoot, this.roadmapPath));
  }

  private issuesDir(): string {
    const dir = path.resolve(this.repoRoot, this.issuesPath);
    assertFencedPath(this.repoRoot, dir);
    return dir;
  }

  private scanRecords(): StoredIssueRecord[] {
    const dir = this.issuesDir();
    if (!fs.existsSync(dir)) return [];

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const records: StoredIssueRecord[] = [];
    for (const entry of entries) {
      if (records.length >= MAX_ISSUES_IN_DIR) break;
      if (entry.isSymbolicLink()) {
        throw new McpSkillsError("symbolic link issue file is not allowed", 403, "forbidden");
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const fullPath = path.join(dir, entry.name);
      assertFencedPath(this.repoRoot, fullPath);
      const read = readBoundedFile(fullPath, MAX_ISSUE_BYTES);
      if (!read) continue;

      const base = entry.name.replace(/\.md$/i, "");
      const numMatch = /^(\d+)/.exec(base);
      const fallbackId = numMatch ? formatIssueId(Number.parseInt(numMatch[1]!, 10)) : base;
      const fallbackTitle = base.replace(/^\d+-?/, "").replace(/-/g, " ") || fallbackId;
      const parsed = parseIssueMarkdown(read.content, fallbackId, fallbackTitle);
      const relPath = path.relative(this.repoRoot, fullPath).replace(/\\/g, "/");
      const digest = digestIssueMarkdown(read.content);

      records.push({
        filePath: fullPath,
        raw: read.content,
        digest,
        mtimeMs: read.mtimeMs,
        meta: parsed.meta,
        body: parsed.body,
        item: {
          id: parsed.meta.id,
          ref: parsed.meta.id,
          title: parsed.meta.title,
          type: parsed.meta.type,
          phase: parsed.meta.phase,
          status: parsed.meta.status,
          priority: parsed.meta.priority,
          ownerFiles: parsed.meta.ownerFiles,
          dependsOn: parsed.meta.dependsOn,
          parentRef: parsed.meta.parentRef,
          githubIssue: parsed.meta.githubIssue,
          dod: parsed.dod,
          body: parsed.body,
          milestoneRef: parsed.meta.milestoneRef,
          keyResultRefs: parsed.meta.keyResultRefs,
          startDate: parsed.meta.startDate,
          dueDate: parsed.meta.dueDate,
          estimateMinutes: parsed.meta.estimateMinutes,
          sourcePath: relPath,
          labels: parsed.meta.labels,
          diagnostics: parsed.meta.diagnostics.length > 0 ? parsed.meta.diagnostics : null,
          contentDigest: digest,
          updatedAt: Math.round(read.mtimeMs),
        },
      });
    }

    records.sort((a, b) => numericIssuePart(a.item.id) - numericIssuePart(b.item.id));
    return records;
  }

  private findRecord(ref: string): StoredIssueRecord | null {
    const target = ref.trim().toLowerCase();
    if (!target) return null;
    for (const record of this.scanRecords()) {
      if (
        record.item.id.toLowerCase() === target ||
        record.item.ref.toLowerCase() === target ||
        (record.item.githubIssue && record.item.githubIssue.toLowerCase() === target)
      ) {
        return record;
      }
    }
    return null;
  }

  private scanOkrDirectory(dir: string, output: Set<string>): void {
    if (!fs.existsSync(dir)) return;
    assertFencedPath(this.repoRoot, dir);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        throw new McpSkillsError("symbolic link OKR file is not allowed", 403, "forbidden");
      }
      const fullPath = path.join(dir, entry.name);
      assertFencedPath(this.repoRoot, fullPath);
      if (entry.isDirectory()) {
        this.scanOkrDirectory(fullPath, output);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const read = readBoundedFile(fullPath, MAX_ISSUE_BYTES);
      if (!read) continue;
      for (const match of read.content.matchAll(/\bKR-[A-Za-z0-9._-]+\b/g)) {
        output.add(match[0]);
      }
    }
  }

  private knownKeyResults(): Set<string> {
    if (this.providedKnownKeyResults) {
      this.knownKeyResultsCache ??= new Set(this.providedKnownKeyResults);
      return this.knownKeyResultsCache;
    }
    if (this.knownKeyResultsCache) return this.knownKeyResultsCache;
    const refs = new Set<string>();
    const okrDir = path.resolve(this.repoRoot, "docs", "okr");
    this.scanOkrDirectory(okrDir, refs);
    const singleFile = path.resolve(this.repoRoot, "docs", "okr.md");
    if (refs.size < MAX_OKR_FILES && fs.existsSync(singleFile)) {
      assertFencedPath(this.repoRoot, singleFile);
      const read = readBoundedFile(singleFile, MAX_ISSUE_BYTES);
      if (read) {
        for (const match of read.content.matchAll(/\bKR-[A-Za-z0-9._-]+\b/g)) {
          refs.add(match[0]);
        }
      }
    }
    this.knownKeyResultsCache = refs;
    return refs;
  }

  private validateKeyResultRefs(refs: readonly string[] | undefined): void {
    if (!refs || refs.length === 0) return;
    const known = this.knownKeyResults();
    const unknown = refs.filter((reference) => {
      const native = krNativeId(reference);
      return !native || (!known.has(reference.trim()) && !known.has(native));
    });
    if (unknown.length > 0) {
      throw new McpSkillsError(
        `Unknown key result reference(s): ${unknown.map(redactDetailText).join(", ")}`,
        400,
        "validation_failed",
      );
    }
  }

  private readRevision(record: StoredIssueRecord, patch?: WorkItemPatch): RevisionRead {
    assertFencedPath(this.repoRoot, record.filePath);
    const current = readBoundedFile(record.filePath, MAX_ISSUE_BYTES);
    if (!current) throw revisionConflict(patch ?? {}, null);
    const result: RevisionRead = {
      content: current.content,
      digest: digestIssueMarkdown(current.content),
      updatedAt: Math.round(current.mtimeMs),
    };
    if (
      patch &&
      patch.expectedDigest !== undefined &&
      patch.expectedDigest !== null &&
      patch.expectedDigest !== result.digest
    ) {
      throw revisionConflict(patch, result);
    }
    if (
      patch &&
      patch.expectedUpdatedAt !== undefined &&
      patch.expectedUpdatedAt !== null &&
      patch.expectedUpdatedAt !== result.updatedAt
    ) {
      throw revisionConflict(patch, result);
    }
    if (result.digest !== record.digest) throw revisionConflict(patch ?? {}, result);
    return result;
  }

  async listItems(filter: WorkItemFilter = {}): Promise<WorkItem[]> {
    const q = filter.search?.trim().toLowerCase();
    return this.scanRecords()
      .map((record) => record.item)
      .filter((item) => {
        if (filter.status && item.status !== filter.status) return false;
        if (filter.phase && item.phase !== filter.phase) return false;
        if (filter.type && item.type !== filter.type) return false;
        if (q) {
          const hit =
            item.ref.toLowerCase().includes(q) ||
            item.title.toLowerCase().includes(q) ||
            item.body.toLowerCase().includes(q) ||
            item.ownerFiles.some((file) => file.toLowerCase().includes(q));
          if (!hit) return false;
        }
        return true;
      });
  }

  async getItem(ref: string): Promise<WorkItem | null> {
    return this.findRecord(ref)?.item ?? null;
  }

  async createItem(input: WorkItemInput): Promise<WorkItem> {
    const title = input.title.trim();
    if (!title) {
      throw new McpSkillsError("WorkItem title is required", 400, "validation_failed");
    }
    if (input.type !== undefined && !isKnownWorkItemType(input.type)) {
      throw new McpSkillsError(`Unknown WorkItem type: ${input.type}`, 400, "validation_failed");
    }
    if (input.status !== undefined && !isKnownWorkItemStatus(input.status)) {
      throw new McpSkillsError(`Unknown WorkItem status: ${input.status}`, 400, "validation_failed");
    }
    if (input.priority !== undefined && !isKnownWorkItemPriority(input.priority)) {
      throw new McpSkillsError(`Unknown WorkItem priority: ${input.priority}`, 400, "validation_failed");
    }
    if (input.startDate !== undefined && input.startDate !== null && !validateIsoDate(input.startDate)) {
      throw new McpSkillsError("startDate must be an ISO-8601 calendar date or instant", 400, "validation_failed");
    }
    if (input.dueDate !== undefined && input.dueDate !== null && !validateIsoDate(input.dueDate)) {
      throw new McpSkillsError("dueDate must be an ISO-8601 calendar date or instant", 400, "validation_failed");
    }
    if (
      input.estimateMinutes !== undefined &&
      input.estimateMinutes !== null &&
      (!Number.isSafeInteger(input.estimateMinutes) || input.estimateMinutes < 0)
    ) {
      throw new McpSkillsError("estimateMinutes must be a non-negative integer or null", 400, "validation_failed");
    }
    this.validateKeyResultRefs(input.keyResultRefs);

    const existing = this.scanRecords();
    const maxNum = existing.reduce((max, record) => Math.max(max, numericIssuePart(record.item.id)), 0);
    const nextNum = maxNum + 1;
    const id = formatIssueId(nextNum);
    const fileName = `${String(nextNum).padStart(3, "0")}-${slugifyWorkItemTitle(title)}.md`;
    const filePath = path.join(this.issuesDir(), fileName);
    assertFencedPath(this.repoRoot, filePath);

    const meta: IssueFrontmatter = {
      id,
      title,
      type: input.type ?? "feature",
      phase: input.phase ?? null,
      status: input.status ?? "backlog",
      priority: input.priority ?? "p2",
      ownerFiles: [...(input.ownerFiles ?? [])],
      dependsOn: [...(input.dependsOn ?? [])],
      parentRef: input.parentRef ?? null,
      githubIssue: input.githubIssue ?? null,
      labels: [...(input.labels ?? [])],
      milestoneRef: input.milestoneRef ?? null,
      keyResultRefs: [...(input.keyResultRefs ?? [])],
      startDate: input.startDate ?? null,
      dueDate: input.dueDate ?? null,
      estimateMinutes: input.estimateMinutes ?? null,
      extra: {},
      diagnostics: [],
    };

    const body = defaultBodyFor(input);
    const markdown = serializeIssueMarkdown(meta, body);
    atomicWriteFile(filePath, markdown, ISSUE_FILE_MODE);
    return (await this.getItem(id))!;
  }

  async updateItem(ref: string, patch: WorkItemPatch): Promise<WorkItem> {
    const record = this.findRecord(ref);
    if (!record) {
      throw new McpSkillsError(`WorkItem not found: ${ref}`, 404, "work_item_not_found");
    }

    validatePatchEnums(patch);
    this.validateKeyResultRefs(patch.keyResultRefs);
    const meaningful = buildMeaningfulPatch(record, patch);
    if (meaningful.dependsOn !== undefined) {
      detectDependencyCycle(this.scanRecords(), record.item.ref, meaningful.dependsOn);
    }
    const next = nextMeta(record.meta, meaningful);

    // Source preflight is mandatory even for legacy clients that omitted a revision.
    const current = this.readRevision(record, patch);
    if (Object.keys(meaningful).length === 0) {
      const parsed = parseIssueMarkdown(current.content, record.meta.id, record.meta.title);
      return this.recordItem(record.filePath, current, parsed).item;
    }

    const patched = patchIssueMarkdown(current.content, meaningful);
    if (patched === current.content) {
      return (await this.getItem(record.item.id))!;
    }

    // Keep arithmetic/id fields out of reach: only declared fields are rendered above.
    if (next.id !== record.meta.id) {
      throw new McpSkillsError("WorkItem id cannot be patched", 400, "validation_failed");
    }
    atomicWriteFile(record.filePath, patched, ISSUE_FILE_MODE);
    return (await this.getItem(record.item.id))!;
  }

  private recordItem(filePath: string, current: RevisionRead, parsed: ReturnType<typeof parseIssueMarkdown>): StoredIssueRecord {
    const relPath = path.relative(this.repoRoot, filePath).replace(/\\/g, "/");
    return {
      filePath,
      raw: current.content,
      digest: current.digest,
      mtimeMs: current.updatedAt,
      meta: parsed.meta,
      body: parsed.body,
      item: {
        id: parsed.meta.id,
        ref: parsed.meta.id,
        title: parsed.meta.title,
        type: parsed.meta.type,
        phase: parsed.meta.phase,
        status: parsed.meta.status,
        priority: parsed.meta.priority,
        ownerFiles: parsed.meta.ownerFiles,
        dependsOn: parsed.meta.dependsOn,
        parentRef: parsed.meta.parentRef,
        githubIssue: parsed.meta.githubIssue,
        dod: parsed.dod,
        body: parsed.body,
        milestoneRef: parsed.meta.milestoneRef,
        keyResultRefs: parsed.meta.keyResultRefs,
        startDate: parsed.meta.startDate,
        dueDate: parsed.meta.dueDate,
        estimateMinutes: parsed.meta.estimateMinutes,
        sourcePath: relPath,
        labels: parsed.meta.labels,
        diagnostics: parsed.meta.diagnostics.length > 0 ? parsed.meta.diagnostics : null,
        contentDigest: current.digest,
        updatedAt: current.updatedAt,
      },
    };
  }

  async appendComment(ref: string, comment: string, revision?: Pick<WorkItemPatch, "expectedDigest" | "expectedUpdatedAt">): Promise<WorkItem> {
    const record = this.findRecord(ref);
    if (!record) {
      throw new McpSkillsError(`WorkItem not found: ${ref}`, 404, "work_item_not_found");
    }
    const clean = comment.trim();
    if (!clean) return record.item;
    const current = this.readRevision(record, revision);
    const patched = appendCommentToMarkdown(current.content, clean);
    atomicWriteFile(record.filePath, patched, ISSUE_FILE_MODE);
    return (await this.getItem(record.meta.id))!;
  }

  async listPhases(): Promise<PhaseSummary[]> {
    const roadmapAbs = path.resolve(this.repoRoot, this.roadmapPath);
    assertFencedPath(this.repoRoot, roadmapAbs);
    const roadmapRead = readBoundedFile(roadmapAbs, MAX_ISSUE_BYTES);
    const definedPhases = roadmapRead ? parseRoadmapPhases(roadmapRead.content) : [];
    const items = await this.listItems();
    return buildPhaseSummaries(definedPhases, items);
  }
}
