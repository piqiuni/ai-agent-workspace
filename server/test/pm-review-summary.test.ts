import assert from "node:assert/strict";
import test from "node:test";
import type { ArtifactAcceptanceEvent } from "../src/pm/artifacts/types.js";
import type { OkrDocument, OkrEvidence } from "../src/pm/okr/types.js";
import type { WorkItem } from "../src/pm/types.js";
import { summarizeReview, type ReviewSummaryInput } from "../src/pm/reviews/summary.js";

const ref = (kind: string, scope: string, id: string, project = "project") =>
  `sovrel-ref:v1:${JSON.stringify([project, kind, scope, id])}`;
const taskRef = ref("work-item", "markdown", "MD-001");
const artifactRef = ref("artifact", "artifact", "artifact_one");
const versionRef = ref("artifact-version", "artifact_one", "artifact-version_one");
const at = Date.parse("2026-12-05T12:00:00Z");
function accept(eventId = "accept-one"): ArtifactAcceptanceEvent {
  return { schemaVersion: 1, eventId, operationId: eventId, projectId: "project",
    targetRef: taskRef, artifactRef, versionRef, actor: { kind: "human", userId: "user" },
    at, action: "accept", targetAcceptEventId: null, evidence: [], note: null };
}
function input(patch: Partial<ReviewSummaryInput> = {}): ReviewSummaryInput {
  return { projectId: "project", trackerInstanceId: "markdown",
    period: { startDate: "2026-12-01", endDate: "2027-01-01", timeZone: "UTC" },
    sampledAt: Date.parse("2027-01-02T00:00:00Z"), acceptance: [],
    items: [{ ref: "MD-001", title: "Done without acceptance", status: "done",
      dod: [{ text: "Checked", checked: true }], updatedAt: at } as WorkItem],
    okrDocuments: [], sourceAvailable: () => true, ...patch };
}

test("review never infers human acceptance from task completion or checked DoD", () => {
  const view = summarizeReview(input());
  assert.equal(view.acceptedTasks.length, 0);
  assert.equal(view.artifacts.length, 0);
  assert.ok(view.diagnostics.includes("acceptance_history_missing"));
});

test("review deduplicates exact acceptance events and task identities; lost sources retain evidence", () => {
  const event = accept();
  const view = summarizeReview(input({ acceptance: [event, event, accept("another")],
    items: [], sourceAvailable: () => false }));
  assert.equal(view.acceptedTasks.length, 1);
  assert.equal(view.acceptedTasks[0]?.title, null);
  assert.equal(view.acceptedTasks[0]?.events.length, 2);
  assert.equal(view.artifacts.length, 1);
  assert.deepEqual(view.unavailable, [artifactRef, versionRef, taskRef].sort());
});

test("review reports missing acceptance evidence without fetching or discarding references", () => {
  const evidenceVersion = ref("artifact-version", "evidence", "version");
  const evidenceArtifact = ref("artifact", "artifact", "evidence");
  const criterion = ref("criterion", "MD-001", "criterion");
  const event = { ...accept(), evidence: [{ artifactRef: evidenceArtifact,
    versionRef: evidenceVersion, criterionRef: criterion, digest: null }] };
  const view = summarizeReview(input({ acceptance: [event],
    sourceAvailable: reference => ![evidenceVersion, evidenceArtifact, criterion].includes(reference) }));
  assert.deepEqual(view.unavailable, [evidenceVersion, evidenceArtifact, criterion].sort());
  assert.deepEqual(view.acceptedTasks[0]?.events[0]?.evidence, event.evidence);
});

test("review revocation removes only its exact accept, including revocations after period end", () => {
  const first = accept();
  const revoke: ArtifactAcceptanceEvent = { ...first, eventId: "revoke", operationId: "revoke",
    at: Date.parse("2027-01-01T12:00:00Z"), action: "revoke", targetAcceptEventId: first.eventId };
  assert.equal(summarizeReview(input({ acceptance: [first, revoke] })).acceptedTasks.length, 0);
  const view = summarizeReview(input({ acceptance: [first, revoke, accept("second")] }));
  assert.equal(view.acceptedTasks[0]?.events.length, 1);
  assert.equal(view.acceptedTasks[0]?.events[0]?.eventId, "second");
  assert.equal(view.revocations.length, 0);
});

test("foreign, conflicting and invalid revocations cannot invent acceptance", () => {
  const event = accept();
  const foreign = { ...event, eventId: "foreign", projectId: "elsewhere" };
  const conflict = { ...event, note: "different bytes" };
  const revoke: ArtifactAcceptanceEvent = { ...event, action: "revoke",
    eventId: "bad-revoke", targetAcceptEventId: "missing" };
  const view = summarizeReview(input({ acceptance: [event, conflict, foreign, revoke] }));
  assert.equal(view.acceptedTasks.length, 0);
  assert.ok(view.diagnostics.includes("acceptance_event_conflict:accept-one"));
  assert.ok(view.diagnostics.includes("invalid_acceptance_event:foreign"));
  assert.ok(view.diagnostics.includes("invalid_acceptance_revocation:bad-revoke"));
});

test("period boundaries exclude next period acceptance and preserve current blockers separately", () => {
  const event = { ...accept(), at: Date.parse("2027-01-01T00:00:00Z") };
  const view = summarizeReview(input({ acceptance: [event],
    items: [{ ref: "MD-002", title: "Still blocked", status: "blocked", updatedAt: 0 } as WorkItem] }));
  assert.equal(view.acceptedTasks.length, 0);
  assert.equal(view.blockers[0]?.title, "Still blocked");
});

test("ambiguous task sources retain acceptance without selecting an arbitrary title", () => {
  const original = input();
  const item = original.items[0]!;
  const view = summarizeReview(input({ acceptance: [accept()],
    items: [item, { ...item, title: "Conflicting duplicate" }] }));
  assert.equal(view.acceptedTasks[0]?.available, false);
  assert.equal(view.acceptedTasks[0]?.title, null);
  assert.ok(view.unavailable.includes(taskRef));
  assert.ok(view.diagnostics.includes(`ambiguous_task_reference:${taskRef}`));
});

test("metric history preserves zero, corrections and explicit revocation without inventing measurements", () => {
  const evidence: OkrEvidence[] = [
    { projectId: "project", cycle: "2026", krId: "kr", eventId: "initial",
      timestamp: "2026-11-30T12:00:00Z", source: "manual", action: "measurement", value: 0 },
    { projectId: "project", cycle: "2026", krId: "kr", eventId: "corrected",
      timestamp: "2026-12-05T12:00:00Z", source: "manual", action: "correction",
      value: 3, supersedes: "initial" },
    { projectId: "project", cycle: "2026", krId: "kr", eventId: "revoked",
      timestamp: "2026-12-06T12:00:00Z", source: "manual", action: "revoke", supersedes: "corrected" },
  ];
  const document: OkrDocument = { projectId: "project", path: "docs/okr.md", cycle: "2026",
    digest: "digest", diagnostics: [], objectives: [{ id: "objective", title: "Objective",
      keyResults: [{ projectId: "project", cycle: "2026", krId: "kr", objectiveId: "objective",
        title: "Metric", source: null, reference: ref("okr-kr", "2026", "kr"),
        kind: "count", baseline: 0, target: 10, current: null,
        measurement: { state: "unmeasured", ratio: null, percentage: null, diagnostics: [] },
        dependsOn: [], evidence, diagnostics: [] }] }] };
  const view = summarizeReview(input({ okrDocuments: [document], sourceAvailable: () => false }));
  assert.equal(view.metricChanges.length, 1);
  assert.equal(view.metricChanges[0]?.before?.value, 0);
  assert.equal(view.metricChanges[0]?.after, null);
  assert.deepEqual(view.metricChanges[0]?.events.map(event => event.eventId), ["corrected", "revoked"]);
  assert.deepEqual(view.metricChanges[0]?.diagnostics, []);
  assert.equal(view.metricChanges[0]?.available, false);
  assert.deepEqual(view.unavailable, [ref("okr-kr", "2026", "kr")]);
});
