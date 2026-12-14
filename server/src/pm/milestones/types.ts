import type { WorkItem } from "../types.js";

export type PlanningKind = "phase" | "milestone";
export type PlanningDiagnosticCode =
  | "missing_document" | "unreadable_document" | "duplicate_id" | "invalid_field"
  | "invalid_reference" | "missing_reference" | "ambiguous_reference"
  | "dependency_cycle" | "multiple_phases" | "evidence_missing" | "acceptance_pending";

export interface PlanningDiagnostic {
  code: PlanningDiagnosticCode;
  path: string | null;
  ref: string | null;
  detail: string;
}

export interface PlanningNode {
  projectId: string;
  kind: PlanningKind;
  id: string;
  ref: string;
  path: string;
  line: number;
  title: string;
  scope: string[];
  startDate: string | null;
  dueDate: string | null;
  taskRefs: string[];
  dependsOn: string[];
  phaseRefs: string[];
  deliverables: string[];
  evidence: string[];
  acceptance: Array<{ text: string; checked: boolean }>;
}

export interface PlanningDocument {
  path: string;
  nodes: PlanningNode[];
  diagnostics: PlanningDiagnostic[];
}

export interface PlanningSummary extends PlanningNode {
  state: "unknown" | "planned" | "in_progress" | "blocked" | "ready_for_acceptance" | "complete";
  scheduling: "unscheduled" | "scheduled" | "overdue";
  total: number;
  active: number;
  done: number;
  cancelled: number;
  blocked: number;
  items: WorkItem[];
  diagnostics: PlanningDiagnostic[];
}

export interface ProjectMilestoneView {
  projectId: string;
  sampledAt: string;
  timeZone: string;
  nodes: PlanningSummary[];
  unscheduled: WorkItem[];
  next: string | null;
  diagnostics: PlanningDiagnostic[];
}

export function planningRef(projectId: string, kind: PlanningKind, id: string): string {
  return `sovrel-ref:v1:${JSON.stringify([projectId, kind, kind === "phase" ? "roadmap" : "markdown", id])}`;
}

export function taskRef(projectId: string, tracker: string, ref: string): string {
  return `sovrel-ref:v1:${JSON.stringify([projectId, "work-item", tracker, ref])}`;
}

export function parsePlanningReference(value: string): [string, string, string, string] | null {
  if (!value.startsWith("sovrel-ref:v1:") || value.length > 4096) return null;
  try {
    const tuple: unknown = JSON.parse(value.slice("sovrel-ref:v1:".length));
    return Array.isArray(tuple) && tuple.length === 4
      && tuple.every((part) => typeof part === "string" && part.length > 0 && part.length <= 1024)
      ? tuple as [string, string, string, string] : null;
  } catch { return null; }
}
