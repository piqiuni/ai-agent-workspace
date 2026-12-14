import type { OkrEvidence } from "./types.js";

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
