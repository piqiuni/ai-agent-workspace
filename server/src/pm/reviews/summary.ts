import type { ArtifactAcceptanceEvent } from "../artifacts/types.js";
import { activeEvidence } from "../okr/evidence.js";
import type { OkrDocument } from "../okr/types.js";
import type { WorkItem } from "../types.js";
import { inReviewPeriod, resolveReviewPeriod, type ReviewPeriodInput } from "./period.js";

export interface ReviewSummaryInput {
  projectId: string;
  trackerInstanceId: string;
  period: ReviewPeriodInput;
  sampledAt: number;
  items: readonly WorkItem[];
  acceptance: readonly ArtifactAcceptanceEvent[];
  okrDocuments: readonly OkrDocument[];
  /** Project-scoped availability only; callers must never fetch external URLs. */
  sourceAvailable: (canonicalRef: string) => boolean;
  diagnostics?: readonly string[];
}

function tuple(reference: string, projectId: string): string[] | null {
  if (!reference.startsWith("sovrel-ref:v1:")) return null;
  try {
    const value: unknown = JSON.parse(reference.slice("sovrel-ref:v1:".length));
    return Array.isArray(value) && value.length === 4
      && value.every(part => typeof part === "string" && part.length > 0)
      && value[0] === projectId && reference === `sovrel-ref:v1:${JSON.stringify(value)}` ? value : null;
  } catch { return null; }
}

export function summarizeReview(input: ReviewSummaryInput) {
  if (!Number.isFinite(input.sampledAt)) throw new Error("A valid fixed review clock is required");
  const period = resolveReviewPeriod(input.period);
  const diagnostics = [...(input.diagnostics ?? [])];
  const unavailable = new Set<string>();
  const available = (ref: string) => {
    const result = input.sourceAvailable(ref);
    if (!result) unavailable.add(ref);
    return result;
  };
  const taskReference = (item: WorkItem) =>
    `sovrel-ref:v1:${JSON.stringify([input.projectId, "work-item", input.trackerInstanceId, item.ref])}`;
  const tasks = new Map<string, WorkItem>();
  const ambiguousTasks = new Set<string>();
  for (const item of input.items) {
    const reference = taskReference(item);
    if (tasks.has(reference)) ambiguousTasks.add(reference);
    tasks.set(reference, item);
  }
  for (const reference of ambiguousTasks) {
    tasks.delete(reference);
    diagnostics.push(`ambiguous_task_reference:${reference}`);
  }
  const accepts = new Map<string, ArtifactAcceptanceEvent>();
  const revoked = new Set<string>();
  const revocations: ArtifactAcceptanceEvent[] = [];
  const seen = new Map<string, string>();
  const conflicting = new Set<string>();
  for (const event of input.acceptance) {
    const serialized = JSON.stringify(event);
    if (seen.has(event.eventId) && seen.get(event.eventId) !== serialized) conflicting.add(event.eventId);
    seen.set(event.eventId, serialized);
  }
  for (const eventId of conflicting) diagnostics.push(`acceptance_event_conflict:${eventId}`);
  const processed = new Set<string>();
  for (const event of input.acceptance) {
    if (conflicting.has(event.eventId) || processed.has(event.eventId)) continue;
    processed.add(event.eventId);
    const target = tuple(event.targetRef, input.projectId);
    const artifact = tuple(event.artifactRef, input.projectId);
    const version = tuple(event.versionRef, input.projectId);
    if (event.projectId !== input.projectId || !target || !artifact || !version
      || artifact[1] !== "artifact" || artifact[2] !== "artifact"
      || version[1] !== "artifact-version" || version[2] !== artifact[3]
      || event.actor.kind !== "human" || !event.actor.userId || !Number.isFinite(event.at)) {
      diagnostics.push(`invalid_acceptance_event:${event.eventId}`);
      continue;
    }
    if (event.at > input.sampledAt) continue;
    available(event.targetRef);
    available(event.artifactRef);
    available(event.versionRef);
    for (const evidence of event.evidence) {
      available(evidence.artifactRef);
      available(evidence.versionRef);
      if (evidence.criterionRef) available(evidence.criterionRef);
    }
    if (event.action === "accept" && event.targetAcceptEventId === null) {
      accepts.set(event.eventId, event);
    } else if (event.action === "revoke") {
      const prior = accepts.get(event.targetAcceptEventId);
      if (!prior || prior.targetRef !== event.targetRef || prior.versionRef !== event.versionRef
        || prior.artifactRef !== event.artifactRef || prior.at > event.at) {
        diagnostics.push(`invalid_acceptance_revocation:${event.eventId}`);
        continue;
      }
      revoked.add(prior.eventId);
      if (inReviewPeriod(period, event.at)) revocations.push(event);
    }
  }
  const accepted = [...accepts.values()].filter(event => inReviewPeriod(period, event.at) && !revoked.has(event.eventId));
  const grouped = new Map<string, ArtifactAcceptanceEvent[]>();
  for (const event of accepted) {
    const target = tuple(event.targetRef, input.projectId)!;
    if (target[1] === "work-item" && target[2] === input.trackerInstanceId) {
      grouped.set(event.targetRef, [...(grouped.get(event.targetRef) ?? []), event]);
    }
  }
  const acceptedTasks = [...grouped].map(([reference, events]) => ({
    reference, title: tasks.get(reference)?.title ?? null, events,
    available: tasks.has(reference) && available(reference),
  }));
  for (const task of acceptedTasks) if (!task.available) unavailable.add(task.reference);
  const artifactRefs = [...new Set(accepted.map(event => event.versionRef))].sort();
  const artifacts = artifactRefs.map(reference => ({ reference, available: available(reference) }));
  const metricChanges = input.okrDocuments.filter(doc => doc.projectId === input.projectId).flatMap(doc => {
    diagnostics.push(...doc.diagnostics.map(detail => `okr_document:${doc.path}:${detail}`));
    return doc.objectives.flatMap(objective => objective.keyResults.flatMap(kr => {
      const events = kr.evidence.filter(event => event.projectId === input.projectId && event.cycle === kr.cycle
        && event.krId === kr.krId && Date.parse(event.timestamp) <= input.sampledAt);
      const changes = events.filter(event => inReviewPeriod(period, Date.parse(event.timestamp)));
      if (!changes.length) return [];
      const before = activeEvidence(events.filter(event => Date.parse(event.timestamp) < period.startAt));
      const after = activeEvidence(events.filter(event => Date.parse(event.timestamp) < period.endAt));
      return [{ reference: kr.reference, path: doc.path, title: kr.title, events: changes, available: available(kr.reference),
        before: before.current, after: after.current,
        diagnostics: [...kr.diagnostics, ...before.diagnostics, ...after.diagnostics] }];
    }));
  });
  if (!input.acceptance.length) diagnostics.push("acceptance_history_missing");
  if (!input.okrDocuments.length) diagnostics.push("okr_history_missing");
  return { projectId: input.projectId, period, sampledAt: new Date(input.sampledAt).toISOString(),
    acceptedTasks, revocations, artifacts, metricChanges,
    // Blockers describe the current snapshot; task updatedAt is not a historical status event.
    blockers: input.items.filter(item => item.status === "blocked").map(item => ({
      reference: taskReference(item), title: item.title,
    })),
    unavailable: [...unavailable].sort(), diagnostics: [...new Set(diagnostics)].sort() };
}

export type ReviewSummary = ReturnType<typeof summarizeReview>;
