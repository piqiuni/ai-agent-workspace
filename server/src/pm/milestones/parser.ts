import { planningRef, type PlanningDiagnostic, type PlanningDocument, type PlanningNode } from "./types.js";

function scalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch { /* Retain malformed source for diagnostics. */ }
  }
  return trimmed.replace(/^`(.*)`$/, "$1").replace(/^'(.*)'$/, "$1");
}

/** Only structured list fields and checkboxes are semantic; prose remains untouched. */
export function parsePlanningDocument(
  projectId: string, path: string, kind: "roadmap" | "milestones", content: string,
): PlanningDocument {
  const nodes: PlanningNode[] = [];
  const diagnostics: PlanningDiagnostic[] = [];
  let current: PlanningNode | null = null;
  type Section = "scope" | "deliverables" | "evidence" | "acceptance";
  let section: Section | null = null;
  let list: string | null = null;
  let fence: { char: string; length: number } | null = null;
  let frontmatter = false;
  const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  const invalid = (detail: string) => diagnostics.push({
    code: "invalid_field", path, ref: current?.ref ?? null, detail,
  });
  const create = (id: string, title: string, line: number, nodeKind: "phase" | "milestone") => {
    const node: PlanningNode = { projectId, kind: nodeKind, id, ref: planningRef(projectId, nodeKind, id),
      path, line, title, scope: [], startDate: null, dueDate: null, taskRefs: [],
      dependsOn: [], phaseRefs: [], deliverables: [], evidence: [], acceptance: [] };
    nodes.push(node);
    section = null;
    list = null;
    return node;
  };
  for (const [offset, line] of lines.entries()) {
    if (offset === 0 && line === "---") { frontmatter = true; continue; }
    if (frontmatter) { if (line === "---") frontmatter = false; continue; }
    const delimiter = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter && delimiter[1]![0] === fence.char && delimiter[1]!.length >= fence.length
        && delimiter[2]!.trim() === "") fence = null;
      continue;
    }
    if (delimiter) { fence = { char: delimiter[1]![0]!, length: delimiter[1]!.length }; continue; }
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      list = null;
      const level = heading[1]!.length;
      const title = heading[2]!.trim();
      if (kind === "roadmap" && level === 2) {
        // Match the existing phase grammar, including title-only legacy headings.
        const explicit = /^(?:Phase\s+)?([A-Za-z0-9._-]+)\s*[:·—–-]\s*(.+)$/.exec(title);
        current = create(explicit?.[1] ?? title, explicit?.[2] ?? title, offset + 1, "phase");
      } else if (kind === "milestones" && level === 1) {
        const explicit = /^(?:Milestone\s+)?([A-Za-z0-9._-]+)\s*[:·—–-]\s*(.+)$/.exec(title);
        if (explicit) current = create(explicit[1]!, explicit[2]!, offset + 1, "milestone");
        else { current = null; invalid("Milestone heading requires an explicit stable ID"); }
      } else if (current && level >= (kind === "roadmap" ? 3 : 2)) {
        const sections: Record<string, Section> = { scope: "scope", deliverables: "deliverables",
          evidence: "evidence", acceptance: "acceptance" };
        section = sections[title.toLowerCase()] ?? null;
      } else { current = null; section = null; }
      continue;
    }
    if (!current) continue;
    const field = /^-\s+(startDate|dueDate|tasks|dependsOn|phases|deliverables|evidence|scope):\s*(.*)$/.exec(line);
    if (field) {
      const key = field[1]!;
      const value = field[2]!.trim();
      list = value ? null : key;
      if (key === "startDate" || key === "dueDate") {
        if (current[key] !== null) invalid(`Duplicate ${key}`);
        current[key] = value && value !== "null" ? scalar(value) : null;
      } else if (value) {
        let values: unknown = [scalar(value)];
        if (value.startsWith("[")) {
          try { values = JSON.parse(value); } catch { invalid(`Invalid ${key} list`); continue; }
        }
        if (!Array.isArray(values) || values.some((item) => typeof item !== "string" || item.length > 4096)) {
          invalid(`Invalid ${key} list`); continue;
        }
        addValues(current, key, values as string[]);
      }
      continue;
    }
    const child = /^\s{2,}-\s+(.+)$/.exec(line);
    if (child && list) { addValues(current, list, [scalar(child[1]!)]); continue; }
    if (line.trim()) list = null;
    const checkbox = /^-\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (section === "acceptance" && checkbox) {
      current.acceptance.push({ text: checkbox[2]!.trim(), checked: checkbox[1]!.toLowerCase() === "x" });
      continue;
    }
    const bullet = /^-\s+(.+)$/.exec(line);
    if (section && section !== "acceptance" && bullet) addValues(current, section, [scalar(bullet[1]!)]);
  }
  return { path, nodes, diagnostics };
}

function addValues(node: PlanningNode, key: string, values: string[]): void {
  const target = key === "tasks" ? node.taskRefs : key === "phases" ? node.phaseRefs
    : key === "dependsOn" ? node.dependsOn : key === "deliverables" ? node.deliverables
    : key === "evidence" ? node.evidence : node.scope;
  target.push(...values.map((value) => value.trim()).filter(Boolean));
}
