import path from "node:path";
import { documentDigest } from "../documentIndex.js";
import { activeEvidence, parseEvidence } from "./evidence.js";
import { calculateMetric } from "./measurement.js";
import type { MetricKind, MetricValue, OkrDocument, OkrKeyResult, OkrObjective } from "./types.js";

const KINDS = new Set<MetricKind>(["count", "percent", "decreasing", "boolean", "milestone", "manual"]);
function scalar(raw: string): MetricValue | undefined {
  const value = raw.trim();
  if (value === "null" || value === "") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}
const unquote = (raw: string) => raw.replace(/^(['"`])([\s\S]*)\1$/, "$2").trim();
function visibleLines(content: string): string[] {
  let opening: string | null = null;
  return content.split(/\r?\n/).map((line) => {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (match) {
      if (!opening) opening = match[1]!;
      else if (opening[0] === match[1]![0] && match[1]!.length >= opening.length && !match[2]!.trim()) opening = null;
      return "";
    }
    return opening ? "" : line;
  });
}

export function parseOkrDocument(input: { projectId: string; relativePath: string; content: string }): OkrDocument {
  const { projectId, relativePath, content } = input;
  const lines = visibleLines(content);
  const cycles = lines.flatMap((line) => {
    const match = /^(?:cycle:\s*|#\s*)(\d{4})[- ]?Q([1-4])\b/i.exec(line);
    return match ? [`${match[1]}-Q${match[2]}`] : [];
  });
  const cycle = cycles[0] ?? path.posix.basename(relativePath, ".md");
  const parsedEvidence = parseEvidence(content);
  const document: OkrDocument = {
    projectId, path: relativePath, cycle, digest: documentDigest(content),
    domain: null, archived: false,
    objectives: [], diagnostics: [...parsedEvidence.diagnostics, ...(new Set(cycles).size > 1 ? ["conflicting_cycles"] : [])],
  };
  const metadata = new Set<string>();
  for (const line of lines) {
    if (/^##\s+(?:OBJ|O)-/.test(line)) break;
    const field = /^(domain|archived):\s*(.*?)\s*$/.exec(line);
    if (!field) continue;
    const key = field[1]!;
    if (metadata.has(key)) { document.diagnostics.push(`duplicate_${key}`); continue; }
    metadata.add(key);
    const value = unquote(field[2]!);
    if (key === "archived") {
      if (value === "true" || value === "false") document.archived = value === "true";
      else document.diagnostics.push("invalid_archived");
    } else if (value && value.length <= 200 && !/^[{[\]|>]/.test(value)) {
      document.domain = value;
    } else document.diagnostics.push("invalid_domain");
  }
  let objective: OkrObjective | undefined;
  let kr: OkrKeyResult | undefined;
  const seen = new Set<string>();
  const declaredKinds = new Set<OkrKeyResult>();
  for (const line of lines) {
    const objectiveMatch = /^##\s+((?:OBJ|O)-[A-Za-z0-9_-]+)(?:\s+(.+))?$/.exec(line);
    if (objectiveMatch) {
      objective = { id: objectiveMatch[1]!, title: objectiveMatch[2]?.trim() ?? objectiveMatch[1]!, keyResults: [] };
      document.objectives.push(objective);
      kr = undefined;
      continue;
    }
    const krMatch = /^(?:###\s+|-\s+)(KR-[A-Za-z0-9_-]+)(?:\s+(.+))?$/.exec(line);
    if (krMatch) {
      if (!objective) {
        document.diagnostics.push(`objective_missing:${krMatch[1]}`);
        kr = undefined;
        continue;
      }
      const krId = krMatch[1]!;
      kr = {
        projectId, cycle, krId, objectiveId: objective.id, title: krMatch[2]?.trim() ?? krId,
        kind: "manual", baseline: null, target: null, current: null, source: null,
        reference: `sovrel-ref:v1:${JSON.stringify([projectId, "kr", `okr:${cycle}`, krId])}`,
        dependsOn: [], evidence: [], diagnostics: [], measurement: calculateMetric({ kind: "manual", baseline: null, target: null, current: null }),
      };
      if (seen.has(krId)) document.diagnostics.push(`duplicate_kr:${krId}`);
      seen.add(krId);
      objective.keyResults.push(kr);
      continue;
    }
    if (/^ {0,3}#{1,6}\s/.test(line)) {
      kr = undefined;
      if (/^ {0,3}#{1,2}\s/.test(line)) objective = undefined;
      continue;
    }
    if (!kr) continue;
    const field = /^\s*-\s+(baseline|target|current|unit|currentUnit|source|kind|metric|dependsOn):\s*(.*?)\s*$/.exec(line);
    if (field) {
      const key = field[1]!;
      const value = unquote(field[2]!);
      if (key === "baseline" || key === "target" || key === "current") {
        const parsed = scalar(value);
        if (parsed === undefined) kr.diagnostics.push(`invalid_${key}`);
        else kr[key] = parsed;
      } else if (key === "kind" || key === "metric") {
        declaredKinds.add(kr);
        if (KINDS.has(value as MetricKind)) kr.kind = value as MetricKind;
        else kr.diagnostics.push("unknown_metric_kind");
      } else if (key === "unit" || key === "currentUnit") kr[key] = value;
      else if (key === "source") kr.source = value || null;
    }
    for (const match of line.matchAll(/sovrel-ref:v1:\[[^\r\n]*?\]/g)) {
      try {
        const parts: unknown = JSON.parse(match[0].slice("sovrel-ref:v1:".length));
        if (Array.isArray(parts) && parts.length === 4 && parts.every((value) => typeof value === "string")) {
          if (parts[1] === "work-item" && !kr.dependsOn.includes(match[0])) kr.dependsOn.push(match[0]);
        }
      } catch { kr.diagnostics.push("invalid_reference"); }
    }
  }
  for (const item of document.objectives.flatMap((entry) => entry.keyResults)) {
    // Older templates identify percent/boolean metrics through units only.
    if (!declaredKinds.has(item) && item.unit === "percent") item.kind = "percent";
    if (!declaredKinds.has(item) && typeof item.target === "boolean") item.kind = "boolean";
    item.evidence = parsedEvidence.events.filter((event) =>
      event.projectId === projectId && event.cycle === cycle && event.krId === item.krId);
    const active = activeEvidence(item.evidence);
    item.diagnostics.push(...active.diagnostics);
    if (active.current) {
      item.current = active.current.value ?? null;
      item.currentUnit = active.current.unit;
    } else if (item.evidence.length) {
      item.current = null;
    }
    item.measurement = item.diagnostics.length
      ? { state: "invalid", ratio: null, percentage: null, diagnostics: [...item.diagnostics] }
      : calculateMetric(item);
    if (item.measurement.state === "invalid") {
      document.diagnostics.push(...item.measurement.diagnostics.map((diagnostic) => `${item.krId}:${diagnostic}`));
    }
  }
  return document;
}
