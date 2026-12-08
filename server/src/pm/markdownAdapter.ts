import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, atomicWriteFile, McpSkillsError, readBoundedFile } from "../mcpSkills/fsFence.js";
import {
  parseIssueMarkdown,
  replaceDodSectionInBody,
  serializeIssueMarkdown,
  toggleDodCheckboxInBody,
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
const ISSUE_FILE_MODE = 0o644;

export interface MarkdownTrackerOptions {
  mdRoot?: string;
  roadmapPath?: string;
}

interface StoredIssueRecord {
  filePath: string;
  meta: IssueFrontmatter;
  body: string;
  item: WorkItem;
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

export class MarkdownTrackerAdapter implements ProjectTrackerAdapter {
  readonly mode = "markdown" as const;
  private readonly repoRoot: string;
  private readonly mdRoot: string;
  private readonly roadmapPath: string;

  constructor(repoRoot: string, options: MarkdownTrackerOptions = {}) {
    this.repoRoot = path.resolve(repoRoot);
    this.mdRoot = options.mdRoot?.trim() || ".sovrel";
    this.roadmapPath = options.roadmapPath?.trim() || "docs/roadmap.md";
    // Fail fast on initialization if configured relative roots escape repoRoot.
    assertFencedPath(this.repoRoot, path.resolve(this.repoRoot, this.mdRoot));
    assertFencedPath(this.repoRoot, path.resolve(this.repoRoot, this.roadmapPath));
  }

  private issuesDir(): string {
    const dir = path.resolve(this.repoRoot, this.mdRoot, "issues");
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

      records.push({
        filePath: fullPath,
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
          sourcePath: relPath,
          labels: parsed.meta.labels,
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
            item.ownerFiles.some((f) => f.toLowerCase().includes(q));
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

    const existing = this.scanRecords();
    const maxNum = existing.reduce(
      (max, rec) => Math.max(max, numericIssuePart(rec.item.id)),
      0,
    );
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
      extra: {},
    };

    const body = defaultBodyFor(input);
    const markdown = serializeIssueMarkdown(meta, body);
    atomicWriteFile(filePath, markdown, ISSUE_FILE_MODE);
    return (await this.getItem(id))!;
  }

  async updateItem(ref: string, patch: WorkItemPatch): Promise<WorkItem> {
    const record = this.findRecord(ref);
    if (!record) {
      throw new McpSkillsError(`WorkItem not found: ${ref}`, 404, "not_found");
    }
    assertFencedPath(this.repoRoot, record.filePath);

    const nextMeta: IssueFrontmatter = {
      ...record.meta,
      title: patch.title !== undefined ? patch.title.trim() || record.meta.title : record.meta.title,
      type: patch.type ?? record.meta.type,
      phase: patch.phase !== undefined ? patch.phase : record.meta.phase,
      status: patch.status ?? record.meta.status,
      priority: patch.priority ?? record.meta.priority,
      ownerFiles: patch.ownerFiles !== undefined ? [...patch.ownerFiles] : record.meta.ownerFiles,
      dependsOn: patch.dependsOn !== undefined ? [...patch.dependsOn] : record.meta.dependsOn,
      parentRef: patch.parentRef !== undefined ? patch.parentRef : record.meta.parentRef,
      githubIssue: patch.githubIssue !== undefined ? patch.githubIssue : record.meta.githubIssue,
      labels: patch.labels !== undefined ? [...patch.labels] : record.meta.labels,
    };

    let nextBody = patch.body !== undefined ? patch.body : record.body;
    if (patch.dod !== undefined) {
      nextBody = replaceDodSectionInBody(nextBody, patch.dod);
    } else if (typeof patch.dodIndex === "number" && typeof patch.dodChecked === "boolean") {
      nextBody = toggleDodCheckboxInBody(nextBody, patch.dodIndex, patch.dodChecked);
    }

    const serialized = serializeIssueMarkdown(nextMeta, nextBody);
    atomicWriteFile(record.filePath, serialized, ISSUE_FILE_MODE);
    return (await this.getItem(record.meta.id))!;
  }

  async appendComment(ref: string, comment: string): Promise<WorkItem> {
    const record = this.findRecord(ref);
    if (!record) {
      throw new McpSkillsError(`WorkItem not found: ${ref}`, 404, "not_found");
    }
    const clean = comment.trim();
    if (!clean) return record.item;
    assertFencedPath(this.repoRoot, record.filePath);

    const stamp = new Date().toISOString();
    const block = `### Receipt (${stamp})\n\n${clean}`;
    const trimmedBody = record.body.trimEnd();
    const nextBody = trimmedBody.includes("\n## Notes") || trimmedBody.startsWith("## Notes")
      ? `${trimmedBody}\n\n${block}`
      : `${trimmedBody}${trimmedBody ? "\n\n" : ""}## Notes\n\n${block}`;

    atomicWriteFile(
      record.filePath,
      serializeIssueMarkdown(record.meta, nextBody),
      ISSUE_FILE_MODE,
    );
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
