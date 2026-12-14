import type { WorkItem } from "../types.js";
import { parsePlanningReference, planningRef, taskRef, type PlanningDocument, type PlanningDiagnostic,
  type PlanningNode, type PlanningSummary, type ProjectMilestoneView } from "./types.js";

export interface PlanningSummaryOptions {
  now: Date;
  timeZone: string;
  trackerInstanceId: string;
  evidenceAvailable?: (locator: string, node: PlanningNode) => boolean;
  sourceDiagnostics?: readonly PlanningDiagnostic[];
}

function validDate(value: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
  const instant = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!instant || Number(instant[1]) > 23 || Number(instant[2]) > 59 || Number(instant[3]) > 59
    || Number(instant[4] ?? 0) > 23 || Number(instant[5] ?? 0) > 59) return false;
  return Number.isFinite(Date.parse(value)) && validDate(value.slice(0, 10));
}

function calendarDay(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit",
    day: "2-digit" }).formatToParts(now);
  return ["year", "month", "day"].map((key) => parts.find((part) => part.type === key)!.value).join("-");
}

function dayBoundary(value: string, timeZone: string, end: boolean): number {
  // Find the local calendar boundary, including DST changes.
  let low = Date.parse(`${value}T00:00:00Z`) - 36 * 3600_000;
  let high = low + 96 * 3600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const day = calendarDay(new Date(middle), timeZone);
    if (end ? day <= value : day < value) low = middle;
    else high = middle;
  }
  return high;
}

function deadlineInstant(value: string, timeZone: string): number {
  return value.length === 10 ? dayBoundary(value, timeZone, true) : Date.parse(value);
}

export function summarizePlanning(
  projectId: string, documents: readonly PlanningDocument[], items: readonly WorkItem[],
  options: PlanningSummaryOptions,
): ProjectMilestoneView {
  if (!Number.isFinite(options.now.getTime())) throw new Error("A valid fixed clock is required");
  const today = calendarDay(options.now, options.timeZone); // Also validates the IANA time zone.
  const diagnostics = [...documents.flatMap((doc) => doc.diagnostics), ...(options.sourceDiagnostics ?? [])];
  const nodes = documents.flatMap((doc) => doc.nodes);
  const grouped = new Map<string, PlanningNode[]>();
  const assigned = new Map<string, Set<string>>();
  const nodeItems = new Map<PlanningNode, Set<WorkItem>>();
  const localDiagnostics = new Map<PlanningNode, PlanningDiagnostic[]>();
  const itemMap = new Map<string, WorkItem[]>();
  const report = (node: PlanningNode, code: PlanningDiagnostic["code"], detail: string) => {
    const diagnostic = { code, path: node.path, ref: node.ref, detail };
    diagnostics.push(diagnostic);
    localDiagnostics.get(node)!.push(diagnostic);
  };
  for (const item of items) {
    const ref = taskRef(projectId, options.trackerInstanceId, item.ref);
    itemMap.set(ref, [...(itemMap.get(ref) ?? []), item]);
  }
  for (const node of nodes) {
    grouped.set(node.ref, [...(grouped.get(node.ref) ?? []), node]);
    nodeItems.set(node, new Set());
    localDiagnostics.set(node, documents.find((doc) => doc.path === node.path)?.diagnostics
      .filter((diagnostic) => diagnostic.ref === node.ref || diagnostic.ref === null) ?? []);
  }
  const resolveNode = (from: PlanningNode, raw: string, expected?: "phase") => {
    const ref = raw.startsWith("sovrel-ref:") ? raw : expected
      ? planningRef(projectId, expected, raw) : planningRef(projectId, from.kind, raw);
    const tuple = parsePlanningReference(ref);
    if (!tuple || tuple[0] !== projectId || !["phase", "milestone"].includes(tuple[1])
      || (expected && tuple[1] !== expected)
      || tuple[2] !== (tuple[1] === "phase" ? "roadmap" : "markdown")) {
      report(from, "invalid_reference", raw); return null;
    }
    const candidates = grouped.get(ref) ?? [];
    if (candidates.length !== 1) {
      report(from, candidates.length ? "ambiguous_reference" : "missing_reference", raw);
      return null;
    }
    return candidates[0]!;
  };
  const assign = (node: PlanningNode, item: WorkItem) => {
    nodeItems.get(node)!.add(item);
    const identity = taskRef(projectId, options.trackerInstanceId, item.ref);
    const refs = assigned.get(identity) ?? new Set<string>();
    refs.add(node.ref);
    assigned.set(identity, refs);
  };
  for (const node of nodes) {
    if ((grouped.get(node.ref)?.length ?? 0) > 1) report(node, "duplicate_id", node.id);
    for (const raw of node.taskRefs) {
      const ref = raw.startsWith("sovrel-ref:") ? raw : taskRef(projectId, options.trackerInstanceId, raw);
      const tuple = parsePlanningReference(ref);
      if (!tuple || tuple[0] !== projectId || tuple[1] !== "work-item" || tuple[2] !== options.trackerInstanceId) {
        report(node, "invalid_reference", raw); continue;
      }
      const matches = itemMap.get(ref) ?? [];
      if (matches.length !== 1) report(node, matches.length ? "ambiguous_reference" : "missing_reference", raw);
      else assign(node, matches[0]!);
    }
    for (const field of ["startDate", "dueDate"] as const) {
      if (node[field] && !validDate(node[field]!)) report(node, "invalid_field", `${field}:${node[field]}`);
    }
    if (node.startDate && node.dueDate && validDate(node.startDate) && validDate(node.dueDate)
      && (node.startDate.length === 10 && node.dueDate.length === 10
        ? node.startDate > node.dueDate
        : (node.startDate.length === 10
          ? dayBoundary(node.startDate, options.timeZone, false) : Date.parse(node.startDate))
          > deadlineInstant(node.dueDate, options.timeZone))) report(node, "invalid_field", "date_range");
  }
  for (const item of items) {
    for (const [raw, kind] of [[item.phase, "phase"], [item.milestoneRef, "milestone"]] as const) {
      if (!raw) continue;
      const ref = raw.startsWith("sovrel-ref:") ? raw : planningRef(projectId, kind, raw);
      const matches = grouped.get(ref) ?? [];
      const tuple = parsePlanningReference(ref);
      if (!tuple || tuple[0] !== projectId || tuple[1] !== kind
        || tuple[2] !== (tuple[1] === "phase" ? "roadmap" : "markdown") || matches.length !== 1) {
        diagnostics.push({ code: matches.length > 1 ? "ambiguous_reference" : "missing_reference",
          path: item.sourcePath ?? null, ref, detail: item.ref });
      } else assign(matches[0]!, item);
    }
  }
  const edges = new Map<PlanningNode, PlanningNode[]>();
  for (const node of nodes) {
    edges.set(node, node.dependsOn.map((ref) => resolveNode(node, ref)).filter((ref) => ref !== null));
    const phases = node.phaseRefs.map((ref) => resolveNode(node, ref, "phase")).filter((ref) => ref !== null);
    if (new Set(phases.map((phase) => phase.ref)).size > 1) report(node, "multiple_phases", node.phaseRefs.join(","));
    for (const phase of phases) for (const item of nodeItems.get(node)!) assign(phase, item);
  }
  // Per-root traversal records every member of a cycle without unbounded recursion.
  for (const start of nodes) {
    const pending = [...(edges.get(start) ?? [])];
    const seen = new Set<PlanningNode>();
    while (pending.length) {
      const next = pending.pop()!;
      if (next === start) { report(start, "dependency_cycle", start.ref); break; }
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...(edges.get(next) ?? []));
    }
  }
  for (const [identity, refs] of assigned) {
    const phases = [...refs].filter((ref) => grouped.get(ref)?.[0]?.kind === "phase");
    if (phases.length > 1) for (const ref of phases) {
      for (const node of grouped.get(ref) ?? []) report(node, "multiple_phases", identity);
    }
  }
  const summaries: PlanningSummary[] = nodes.map((node) => {
    const members = [...nodeItems.get(node)!];
    const active = members.filter((item) => item.status !== "cancelled");
    const done = active.filter((item) => item.status === "done").length;
    const blocked = active.filter((item) => item.status === "blocked").length;
    const evidence = new Set(node.evidence.flatMap((entry) => {
      const separator = entry.indexOf(" | ");
      if (separator <= 0) { report(node, "invalid_field", `evidence:${entry}`); return []; }
      const deliverable = entry.slice(0, separator).trim();
      const locator = entry.slice(separator + 3).trim();
      if (!node.deliverables.includes(deliverable) || !options.evidenceAvailable?.(locator, node)) {
        report(node, "evidence_missing", entry); return [];
      }
      return [deliverable];
    }));
    const completeEvidence = node.deliverables.length > 0 && node.deliverables.every((id) => evidence.has(id));
    const accepted = node.acceptance.length > 0 && node.acceptance.every((item) => item.checked);
    const workDone = active.length > 0 && done === active.length;
    let state: PlanningSummary["state"] = active.length === 0 ? "unknown" : blocked ? "blocked"
      : workDone ? "ready_for_acceptance" : members.some((item) => ["in_progress", "review"].includes(item.status))
        ? "in_progress" : "planned";
    if (workDone && !completeEvidence) report(node, "evidence_missing", "Every deliverable needs available evidence");
    if (workDone && !accepted) report(node, "acceptance_pending", "Explicit acceptance checkboxes required");
    if (workDone && completeEvidence && accepted && localDiagnostics.get(node)!.length === 0) state = "complete";
    if (localDiagnostics.get(node)!.some((diagnostic) => !["evidence_missing", "acceptance_pending"].includes(diagnostic.code))) {
      state = "blocked";
    }
    if (state === "complete" && options.sourceDiagnostics?.length) state = "blocked";
    return { ...node, state, scheduling: "unscheduled",
      total: members.length, active: active.length, done, cancelled: members.length - active.length,
      blocked, items: members, diagnostics: [...localDiagnostics.get(node)!, ...(options.sourceDiagnostics ?? [])] };
  });
  // A dependency with unresolved acceptance blocks delivery, even when all tasks ended.
  for (let pass = 0; pass < summaries.length; pass++) {
    let changed = false;
    for (const [index, summary] of summaries.entries()) {
      const dependencies = edges.get(nodes[index]!) ?? [];
      if (dependencies.some((dependency) => summaries[nodes.indexOf(dependency)]?.state !== "complete")
        && !["unknown", "blocked"].includes(summary.state)) {
        summary.state = "blocked";
        changed = true;
      }
    }
    if (!changed) break;
  }
  // Dates and next delivery must use final states after every delivery blocker.
  for (const summary of summaries) {
    const due = summary.dueDate;
    const overdue = due && validDate(due) && summary.state !== "complete"
      && (due.length === 10 ? due < today : Date.parse(due) < options.now.getTime());
    summary.scheduling = overdue ? "overdue" : due && validDate(due) ? "scheduled" : "unscheduled";
  }
  const next = summaries.filter((node) => node.state !== "complete" && node.dueDate && validDate(node.dueDate))
    .sort((a, b) => deadlineInstant(a.dueDate!, options.timeZone) - deadlineInstant(b.dueDate!, options.timeZone)
      || a.ref.localeCompare(b.ref))[0]?.ref ?? null;
  return { projectId, sampledAt: options.now.toISOString(), timeZone: options.timeZone, nodes: summaries,
    unscheduled: items.filter((item) => !assigned.has(taskRef(projectId, options.trackerInstanceId, item.ref))),
    next, diagnostics };
}
