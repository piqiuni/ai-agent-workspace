import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, readBoundedFile } from "../mcpSkills/fsFence.js";
import type { PhaseSummary, PmDocEntry, WorkItem } from "./types.js";

const DOC_MAX_BYTES = 256 * 1024;
const MAX_DOCS_PER_DIR = 120;

export interface ParsedRoadmapPhase {
  id: string;
  title: string;
}

export function parseRoadmapPhases(content: string): ParsedRoadmapPhase[] {
  const phases: ParsedRoadmapPhase[] = [];
  const seen = new Set<string>();
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const headingMatch = /^##\s+(.+?)\s*$/.exec(line);
    if (!headingMatch) continue;
    const rawHeading = headingMatch[1]!.trim();
    const explicitMatch =
      /^(?:Phase\s+)?([A-Za-z0-9._-]+)\s*[:·—–-]\s*(.+)$/.exec(rawHeading);
    const id = explicitMatch ? explicitMatch[1]!.trim() : rawHeading;
    const title = explicitMatch ? explicitMatch[2]!.trim() : rawHeading;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    phases.push({ id, title });
  }

  return phases;
}

export function buildPhaseSummaries(
  definedPhases: readonly ParsedRoadmapPhase[],
  items: readonly WorkItem[],
): PhaseSummary[] {
  const orderedIds: string[] = [];
  const titles = new Map<string, string>();
  const grouped = new Map<string, WorkItem[]>();

  for (const phase of definedPhases) {
    if (!titles.has(phase.id)) {
      orderedIds.push(phase.id);
      titles.set(phase.id, phase.title);
      grouped.set(phase.id, []);
    }
  }

  for (const item of items) {
    const key = item.phase?.trim() || "unscheduled";
    if (!titles.has(key)) {
      orderedIds.push(key);
      titles.set(key, key === "unscheduled" ? "Unscheduled" : key);
      grouped.set(key, []);
    }
    grouped.get(key)!.push(item);
  }

  return orderedIds.map((id) => {
    const phaseItems = grouped.get(id) ?? [];
    return {
      id,
      title: titles.get(id) ?? id,
      milestoneNumber: null,
      total: phaseItems.length,
      done: phaseItems.filter((item) => item.status === "done").length,
      inProgress: phaseItems.filter((item) => item.status === "in_progress").length,
      ready: phaseItems.filter((item) => item.status === "ready").length,
      blocked: phaseItems.filter((item) => item.status === "blocked").length,
      items: phaseItems,
    };
  });
}

function firstHeadingOrName(content: string, fallbackName: string): string {
  const match = /^#\s+(.+)$/m.exec(content);
  return match?.[1]?.trim() || fallbackName;
}

function collectMarkdownFiles(
  repoRoot: string,
  subDir: string,
  category: PmDocEntry["category"],
): PmDocEntry[] {
  const targetDir = path.resolve(repoRoot, subDir);
  assertFencedPath(repoRoot, targetDir);
  if (!fs.existsSync(targetDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: PmDocEntry[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_DOCS_PER_DIR) break;
    if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".md")) continue;
    const fullPath = path.join(targetDir, entry.name);
    assertFencedPath(repoRoot, fullPath);
    try {
      const read = readBoundedFile(fullPath, DOC_MAX_BYTES);
      if (!read) continue;
      const rel = path.relative(repoRoot, fullPath).replace(/\\/g, "/");
      out.push({
        path: rel,
        title: firstHeadingOrName(read.content, entry.name),
        category,
        updatedAt: Math.round(read.mtimeMs),
      });
    } catch {
      /* skip oversized or unreadable candidate cleanly */
    }
  }
  return out;
}

export function listProjectPmDocs(
  repoRoot: string,
  options: { mdRoot?: string; roadmapPath?: string } = {},
): PmDocEntry[] {
  const resolvedRoot = path.resolve(repoRoot);
  const docs: PmDocEntry[] = [];
  const roadmapRel = (options.roadmapPath || "docs/roadmap.md").replace(/\\/g, "/");
  const mdRoot = (options.mdRoot || ".sovrel").replace(/\\/g, "/");

  const addSingle = (relPath: string, category: PmDocEntry["category"]) => {
    const abs = path.resolve(resolvedRoot, relPath);
    assertFencedPath(resolvedRoot, abs);
    try {
      const read = readBoundedFile(abs, DOC_MAX_BYTES);
      if (!read) return;
      docs.push({
        path: path.relative(resolvedRoot, abs).replace(/\\/g, "/"),
        title: firstHeadingOrName(read.content, path.basename(relPath)),
        category,
        updatedAt: Math.round(read.mtimeMs),
      });
    } catch {
      /* ignore missing/oversized file */
    }
  };

  addSingle(roadmapRel, "roadmap");
  addSingle("docs/progress.md", "progress");
  docs.push(...collectMarkdownFiles(resolvedRoot, "docs/specs", "spec"));
  docs.push(...collectMarkdownFiles(resolvedRoot, "docs/adr", "adr"));
  docs.push(...collectMarkdownFiles(resolvedRoot, `${mdRoot}/issues`, "issue"));

  return docs;
}

export function readProjectPmDoc(
  repoRoot: string,
  relativePath: string,
): { path: string; content: string; updatedAt: number } | null {
  const resolvedRoot = path.resolve(repoRoot);
  const abs = path.resolve(resolvedRoot, relativePath);
  assertFencedPath(resolvedRoot, abs);
  const read = readBoundedFile(abs, DOC_MAX_BYTES);
  if (!read) return null;
  return {
    path: path.relative(resolvedRoot, abs).replace(/\\/g, "/"),
    content: read.content,
    updatedAt: Math.round(read.mtimeMs),
  };
}
