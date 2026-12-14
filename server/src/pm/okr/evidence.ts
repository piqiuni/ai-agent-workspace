import { McpSkillsError } from "../../mcpSkills/fsFence.js";
import type { OkrEvidence, OkrIdentity } from "./types.js";

export const EVIDENCE_FENCE = "sovrel-okr-evidence";
const identityKey = (identity: OkrIdentity) => JSON.stringify([identity.projectId, identity.cycle, identity.krId]);

export function validateEvidence(value: unknown): OkrEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_evidence");
  const allowed = new Set(["projectId", "cycle", "krId", "eventId", "timestamp", "source", "action", "value", "unit", "supersedes", "note"]);
  if (Object.keys(value).some((key) => !allowed.has(key)) || JSON.stringify(value).length > 8192) throw new Error("invalid_evidence_fields");
  const event = value as OkrEvidence;
  for (const key of ["projectId", "cycle", "krId", "eventId", "timestamp", "source"] as const) {
    if (typeof event[key] !== "string" || !event[key].trim() || event[key].length > 512) throw new Error("invalid_evidence");
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(event.timestamp) || !Number.isFinite(Date.parse(event.timestamp))) {
    throw new Error("invalid_evidence_timestamp");
  }
  if (!["measurement", "correction", "revoke"].includes(event.action)) throw new Error("invalid_evidence_action");
  if (event.action === "revoke" && "value" in event) throw new Error("revocation_value_forbidden");
  if (event.action === "measurement" && "supersedes" in event) throw new Error("measurement_target_forbidden");
  if (event.supersedes !== undefined && (typeof event.supersedes !== "string" || event.supersedes.length > 512)) {
    throw new Error("invalid_evidence_target");
  }
  if (event.action !== "revoke" && event.value !== null && typeof event.value !== "boolean"
    && (typeof event.value !== "number" || !Number.isFinite(event.value))) throw new Error("invalid_evidence_value");
  if (event.action !== "measurement" && (typeof event.supersedes !== "string" || !event.supersedes.trim())) {
    throw new Error("evidence_target_required");
  }
  if (event.unit !== undefined && (typeof event.unit !== "string" || event.unit.length > 100)) throw new Error("invalid_evidence_unit");
  if (event.note !== undefined && (typeof event.note !== "string" || event.note.length > 4000)) throw new Error("invalid_evidence_note");
  return {
    projectId: event.projectId, cycle: event.cycle, krId: event.krId, eventId: event.eventId,
    timestamp: event.timestamp, source: event.source, action: event.action,
    ...(event.action !== "revoke" ? { value: event.value } : {}),
    ...(event.unit !== undefined ? { unit: event.unit } : {}),
    ...(event.supersedes !== undefined ? { supersedes: event.supersedes } : {}),
    ...(event.note !== undefined ? { note: event.note } : {}),
  };
}

export function parseEvidence(content: string): { events: OkrEvidence[]; diagnostics: string[] } {
  const events: OkrEvidence[] = [];
  const diagnostics: string[] = [];
  const seen = new Map<string, string>();
  const blocks: string[][] = [];
  let opening: string | null = null;
  let collected: string[] | null = null;
  for (const line of content.split(/\r?\n/)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!opening && fence) {
      opening = fence[1]!;
      collected = fence[2]!.trim() === EVIDENCE_FENCE ? [] : null;
    } else if (opening && fence && opening[0] === fence[1]![0]
      && fence[1]!.length >= opening.length && !fence[2]!.trim()) {
      if (collected) blocks.push(collected);
      opening = null;
      collected = null;
    } else if (collected) collected.push(line);
  }
  if (collected) diagnostics.push("unterminated_evidence");
  for (const block of blocks) {
    for (const line of block.filter((entry) => entry.trim())) {
      try {
        if (line.length > 8192 || events.length >= 2000) throw new Error("evidence_limit_exceeded");
        const event = validateEvidence(JSON.parse(line));
        const key = JSON.stringify([identityKey(event), event.eventId]);
        const serialized = JSON.stringify(event);
        if (seen.has(key)) {
          if (seen.get(key) !== serialized) diagnostics.push(`evidence_id_conflict:${event.eventId}`);
          continue;
        }
        seen.set(key, serialized);
        events.push(event);
      } catch (error) {
        diagnostics.push(error instanceof Error ? error.message : "invalid_evidence");
      }
    }
  }
  return { events, diagnostics };
}

/** File order is authoritative; timestamps describe evidence, never reorder corrections. */
export function activeEvidence(events: OkrEvidence[]): { current: OkrEvidence | null; diagnostics: string[] } {
  const active = new Map<string, OkrEvidence>();
  const diagnostics: string[] = [];
  for (const event of events) {
    if (event.action === "measurement") {
      active.set(event.eventId, event);
      continue;
    }
    if (!active.has(event.supersedes!)) {
      diagnostics.push(`evidence_target_not_active:${event.eventId}`);
      continue;
    }
    active.delete(event.supersedes!);
    if (event.action === "correction") active.set(event.eventId, event);
  }
  return { current: [...active.values()].at(-1) ?? null, diagnostics };
}

export function appendEvidence(content: string, input: OkrEvidence): { content: string; appended: boolean } {
  let event: OkrEvidence;
  try { event = validateEvidence(input); } catch (error) {
    throw new McpSkillsError((error as Error).message, 400, "validation_failed");
  }
  const parsed = parseEvidence(content);
  if (parsed.diagnostics.length) throw new McpSkillsError("Resolve evidence diagnostics before appending", 409, "okr_evidence_invalid");
  const sameIdentity = parsed.events.filter((candidate) => identityKey(candidate) === identityKey(event));
  const existing = sameIdentity.find((candidate) => candidate.eventId === event.eventId);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(event)) {
      throw new McpSkillsError("Evidence event ID has different content", 409, "idempotency_conflict");
    }
    return { content, appended: false };
  }
  const candidate = activeEvidence([...sameIdentity, event]);
  if (candidate.diagnostics.length) throw new McpSkillsError("Evidence target is not active", 409, "okr_evidence_target_invalid");
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const suffix = `${content.endsWith("\n") ? "" : eol}${eol}\`\`\`${EVIDENCE_FENCE}${eol}${JSON.stringify(event)}${eol}\`\`\`${eol}`;
  return { content: content + suffix, appended: true };
}
