import fs from "node:fs";
import path from "node:path";
import { assertFencedPath, McpSkillsError } from "../../mcpSkills/fsFence.js";
import { getProjectDocumentIndex } from "../documentIndexRegistry.js";
import type { ProjectDocumentIndex } from "../documentIndex.js";
import { createAdapterForContext, resolveProjectPmContext } from "../workspaceCoupling.js";
import type { WorkItem } from "../types.js";
import { parsePlanningDocument } from "./parser.js";
import { summarizePlanning } from "./summary.js";
import type { PlanningDiagnostic, PlanningNode } from "./types.js";

/** Explicit relative files only; no network request, arbitrary URL or filesystem scan. */
export function localEvidenceAvailable(root: string, locator: string, node: PlanningNode): boolean {
  if (!locator || locator.length > 2048 || /[?#]/.test(locator)
    || /^[a-z][a-z\d+.-]*:/i.test(locator) || path.isAbsolute(locator) || locator.includes("\\")) return false;
  try {
    const decoded = decodeURIComponent(locator);
    if (decoded !== locator || decoded.split("/").includes("..")) return false;
    const absolute = path.resolve(root, path.posix.dirname(node.path), decoded);
    assertFencedPath(root, absolute);
    return fs.lstatSync(absolute).isFile();
  } catch { return false; }
}

export function readIndexedPlanning(
  projectId: string, index: ProjectDocumentIndex, items: readonly WorkItem[],
  options: { now: Date; timeZone: string; trackerInstanceId: string },
) {
  index.recover();
  const snapshot = index.snapshot();
  const documents = [];
  const diagnostics: PlanningDiagnostic[] = snapshot.diagnostics.map((detail) => ({
    code: "unreadable_document", path: null, ref: null, detail,
  }));
  if (!snapshot.documents.some((doc) => doc.kind === "roadmap")) {
    diagnostics.push({ code: "missing_document", path: index.paths.roadmap, ref: null, detail: "roadmap" });
  }
  for (const entry of snapshot.documents.filter((doc) => ["roadmap", "milestones"].includes(doc.kind))) {
    try {
      const read = index.read(entry.path);
      if (!read) throw new Error("missing");
      documents.push(parsePlanningDocument(projectId, entry.path, entry.kind as "roadmap" | "milestones", read.content));
    } catch {
      diagnostics.push({ code: "unreadable_document", path: entry.path, ref: null, detail: entry.kind });
    }
  }
  documents.push({ path: "", nodes: [], diagnostics });
  const view = summarizePlanning(projectId, documents, items, { ...options,
    evidenceAvailable: (locator, node) => localEvidenceAvailable(index.root, locator, node) });
  if (diagnostics.length) for (const node of view.nodes) {
    node.diagnostics.push(...diagnostics);
    if (node.state === "complete") node.state = "blocked";
  }
  return view;
}

export async function getProjectMilestones(
  userId: string, projectId: string, options: { now?: Date; timeZone?: string } = {},
) {
  const context = resolveProjectPmContext(userId, projectId);
  if (context.config.mode !== "markdown" || !context.localRoot || !context.definition) {
    throw new McpSkillsError("Verified Markdown project source required", 409, "config_source_ambiguous");
  }
  const items = await createAdapterForContext(context).listItems();
  return readIndexedPlanning(projectId, getProjectDocumentIndex(userId, projectId), items, {
    now: options.now ?? new Date(), timeZone: options.timeZone ?? "UTC", trackerInstanceId: "markdown",
  });
}
