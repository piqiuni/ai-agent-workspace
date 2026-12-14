import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parsePlanningDocument } from "../src/pm/milestones/parser.js";
import { summarizePlanning } from "../src/pm/milestones/summary.js";
import { planningRef, type PlanningNode } from "../src/pm/milestones/types.js";
import { localEvidenceAvailable, readIndexedPlanning } from "../src/pm/milestones/service.js";
import { ProjectDocumentIndex } from "../src/pm/documentIndex.js";
import { defaultDocumentPaths } from "../src/pm/projectDefinitionYaml.js";
import type { WorkItem } from "../src/pm/types.js";

const project = "project-a";
const now = new Date("2026-12-15T02:00:00Z");
const options = { now, timeZone: "UTC", trackerInstanceId: "markdown" };
const item = (ref: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id: ref, ref, title: ref, type: "task", phase: null, status: "ready", priority: "p2",
  ownerFiles: [], dependsOn: [], parentRef: null, githubIssue: null, dod: [], body: "", updatedAt: 0, ...patch,
});
const roadmap = (content: string) => parsePlanningDocument(project, "docs/roadmap.md", "roadmap", content);
const milestone = (content: string, file = "docs/milestones/a.md") =>
  parsePlanningDocument(project, file, "milestones", content);

test("legacy phases retain explicit IDs across title and path rename; fences cannot create nodes", () => {
  const a = roadmap("## Phase M1: First\n## Plain phase\n~~~~md\n## Fake\n```\n## Also fake\n~~~~\n");
  assert.deepEqual(a.nodes.map((node) => node.id), ["M1", "Plain phase"]);
  const b = parsePlanningDocument(project, "moved.md", "roadmap", "## Phase M1: Renamed");
  assert.equal(a.nodes[0]?.ref, b.nodes[0]?.ref);
  assert.notEqual(planningRef("other-project", "phase", "M1"), a.nodes[0]?.ref);
  const m = milestone("# Example milestone\n## Scope\n- Some scope");
  assert.equal(m.nodes.length, 0);
  assert.equal(m.diagnostics[0]?.code, "invalid_field");
});

test("empty/cancelled-only phases remain unknown; cancelled never supplies delivery acceptance", () => {
  const view = summarizePlanning(project, [roadmap("## M1: Delivery\n## M2: Empty")],
    [item("MD-1", { phase: "M1", status: "cancelled" })], options);
  assert.equal(view.nodes[0]?.cancelled, 1);
  assert.equal(view.nodes[0]?.done, 0);
  assert.equal(view.nodes[0]?.state, "unknown");
  assert.equal(view.nodes[1]?.state, "unknown");
});

test("task completion requires available deliverable evidence and explicit acceptance", () => {
  const doc = milestone("# MS1: Delivery\n- tasks: [\"MD-1\"]\n- deliverables: [\"report\"]\n"
    + "- evidence: [\"report | report.md\"]\n## Acceptance\n- [x] Human reviewed report\n");
  const items = [item("MD-1", { status: "done" }), item("MD-2", { status: "cancelled" })];
  assert.equal(summarizePlanning(project, [doc], items, options).nodes[0]?.state, "ready_for_acceptance");
  const accepted = summarizePlanning(project, [doc], items, { ...options, evidenceAvailable: () => true });
  assert.equal(accepted.nodes[0]?.state, "complete");
  assert.equal(accepted.unscheduled.length, 1);
  doc.nodes[0]!.acceptance[0]!.checked = false;
  assert.equal(summarizePlanning(project, [doc], items, { ...options, evidenceAvailable: () => true })
    .nodes[0]?.state, "ready_for_acceptance");
});

test("overdue scheduling and next delivery follow final dependency states across a chain", () => {
  const completed = (id: string, dependency: string, due: string) => milestone(
    `# ${id}: Delivery\n- tasks: ["MD-${id}"]\n- dueDate: ${due}\n`
    + `- deliverables: ["report"]\n- evidence: ["report | report.md"]\n`
    + (dependency ? `- dependsOn: ["${dependency}"]\n` : "")
    + "## Acceptance\n- [x] Human reviewed report\n", `${id}.md`);
  // Reverse dependency order requires more than one propagation pass.
  const docs = [completed("MS3", "MS2", "2026-12-12"), completed("MS2", "MS1", "2026-12-13"),
    milestone("# MS1: Pending\n- tasks: [\"MD-MS1\"]\n- dueDate: 2026-12-14", "MS1.md")];
  const view = summarizePlanning(project, docs,
    [item("MD-MS3", { status: "done" }), item("MD-MS2", { status: "done" }), item("MD-MS1")],
    { ...options, evidenceAvailable: () => true });
  assert.deepEqual(view.nodes.map(node => node.state), ["blocked", "blocked", "planned"]);
  assert.ok(view.nodes.every(node => node.scheduling === "overdue"));
  assert.equal(view.next, planningRef(project, "milestone", "MS3"));
});

test("missing roadmap downgrades an otherwise complete dated delivery before scheduling and next", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-milestone-source-"));
  const paths = defaultDocumentPaths();
  fs.mkdirSync(path.join(root, paths.milestones), { recursive: true });
  fs.writeFileSync(path.join(root, paths.milestones, "delivery.md"),
    "# MS1: Reviewed delivery\n- tasks: [\"MD-1\"]\n- dueDate: 2026-12-12\n"
    + "- deliverables: [\"report\"]\n- evidence: [\"report | report.md\"]\n"
    + "## Acceptance\n- [x] Human reviewed report\n");
  fs.writeFileSync(path.join(root, paths.milestones, "report.md"), "Reviewed report");
  const index = new ProjectDocumentIndex(root, paths, { watch: false });
  try {
    const view = readIndexedPlanning(project, index, [item("MD-1", { status: "done" })], options);
    const delivery = view.nodes.find(node => node.id === "MS1")!;
    assert.equal(delivery.state, "blocked");
    assert.equal(delivery.scheduling, "overdue");
    assert.equal(view.next, delivery.ref);
    assert.ok(delivery.diagnostics.some(diagnostic => diagnostic.code === "missing_document"));
    fs.mkdirSync(path.dirname(path.join(root, paths.roadmap)), { recursive: true });
    fs.writeFileSync(path.join(root, paths.roadmap), "# Roadmap\n");
    const repaired = readIndexedPlanning(project, index, [item("MD-1", { status: "done" })], options);
    assert.equal(repaired.nodes.find(node => node.id === "MS1")!.state, "complete");
    assert.equal(repaired.nodes.find(node => node.id === "MS1")!.scheduling, "scheduled");
    assert.equal(repaired.next, null);
  } finally { index.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("date-only deadlines end in supplied timezone, instant deadlines compare fixed clock", () => {
  const doc = roadmap("## M1: Local day\n- dueDate: 2026-12-14\n## M2: Instant\n- dueDate: 2026-12-15T01:59:59Z");
  const utc = summarizePlanning(project, [doc], [], options);
  const ny = summarizePlanning(project, [doc], [], { ...options, timeZone: "America/New_York" });
  assert.equal(utc.nodes[0]?.scheduling, "overdue");
  assert.equal(ny.nodes[0]?.scheduling, "scheduled");
  assert.equal(ny.nodes[1]?.scheduling, "overdue");
  const invalid = summarizePlanning(project, [roadmap("## M1: Bad\n- dueDate: 2026-02-30")], [], options);
  assert.equal(invalid.nodes[0]?.state, "blocked");
  const rollover = summarizePlanning(project, [roadmap("## M1: Rollover\n- dueDate: 2026-12-14T24:00:00Z")], [], options);
  assert.equal(rollover.nodes[0]?.state, "blocked");
  const dst = roadmap("## M1: DST\n- dueDate: 2026-03-08");
  assert.equal(summarizePlanning(project, [dst], [], { ...options, now: new Date("2026-03-09T03:59:59Z"),
    timeZone: "America/New_York" }).nodes[0]?.scheduling, "scheduled");
  assert.equal(summarizePlanning(project, [dst], [], { ...options, now: new Date("2026-03-09T04:00:00Z"),
    timeZone: "America/New_York" }).nodes[0]?.scheduling, "overdue");
  assert.throws(() => summarizePlanning(project, [doc], [], { ...options, timeZone: "No/SuchZone" }));
});

test("duplicate IDs across files remain ambiguous; cycles and invalid refs fail closed", () => {
  const a = milestone("# MS1: First\n- dependsOn: [\"MS2\"]\n- tasks: [\"MD-missing\"]");
  const b = milestone("# MS2: Second\n- dependsOn: [\"MS1\"]", "docs/milestones/b.md");
  const cycle = summarizePlanning(project, [a, b], [], options);
  assert.equal(cycle.diagnostics.filter((entry) => entry.code === "dependency_cycle").length, 2);
  const duplicate = summarizePlanning(project, [a, milestone("# MS1: Duplicate", "renamed.md")],
    [item("MD-1", { milestoneRef: "MS1" })], options);
  assert.equal(duplicate.diagnostics.filter((entry) => entry.code === "duplicate_id").length, 2);
  assert.ok(duplicate.diagnostics.some((entry) => entry.code === "ambiguous_reference"));
  const foreign = milestone('# MS3: Third\n- tasks: [\'sovrel-ref:v1:["elsewhere","work-item","markdown","MD-1"]\']');
  // Structured array strings must be JSON; malformed lists are surfaced, never guessed.
  assert.equal(foreign.diagnostics[0]?.code, "invalid_field");
});

test("field kinds cannot cross-assign phase and milestone canonical references", () => {
  const view = summarizePlanning(project, [milestone("# MS1: First")],
    [item("MD-1", { phase: planningRef(project, "milestone", "MS1") })], options);
  assert.equal(view.nodes[0]?.total, 0);
  assert.equal(view.unscheduled.length, 1);
  assert.ok(view.diagnostics.some((entry) => entry.code === "missing_reference"));
});

test("date ranges and next deadline compare instants across offsets and local calendar days", () => {
  const doc = roadmap("## M1: Invalid\n- startDate: 2026-12-15T10:00:00Z\n- dueDate: 2026-12-15T10:30:00+01:00\n"
    + "## M2: Valid local start\n- startDate: 2026-12-15\n- dueDate: 2026-12-15T06:00:00Z");
  const view = summarizePlanning(project, [doc], [], { ...options, timeZone: "America/New_York" });
  assert.ok(view.nodes[0]?.diagnostics.some((entry) => entry.detail === "date_range"));
  assert.ok(!view.nodes[1]?.diagnostics.some((entry) => entry.detail === "date_range"));
  const order = summarizePlanning(project, [roadmap("## M1: Later\n- dueDate: 2026-12-15T01:00:00-05:00\n"
    + "## M2: Earlier\n- dueDate: 2026-12-15T03:00:00Z")], [], options);
  assert.equal(order.next, planningRef(project, "phase", "M2"));
  const calendar = summarizePlanning(project, [roadmap("## M1: Local day\n- dueDate: 2026-12-14\n"
    + "## M2: Instant\n- dueDate: 2026-12-15T04:00:00Z")], [], { ...options, timeZone: "America/New_York" });
  assert.equal(calendar.next, planningRef(project, "phase", "M2"));
});

test("multi-phase assignments are visible and duplicate task membership is deduplicated", () => {
  const doc = roadmap("## M1: First\n- tasks: [\"MD-1\", \"MD-1\"]\n## M2: Second\n- tasks: [\"MD-1\"]");
  const view = summarizePlanning(project, [doc], [item("MD-1")], options);
  assert.equal(view.nodes[0]?.total, 1);
  assert.equal(view.diagnostics.filter((entry) => entry.code === "multiple_phases").length, 2);
  assert.ok(view.nodes.every((node) => node.state === "blocked"));
});

test("configured index reads only, reports missing roadmap and validates local evidence without network", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-milestones-"));
  const paths = defaultDocumentPaths();
  fs.mkdirSync(path.join(root, paths.milestones), { recursive: true });
  const file = path.join(root, paths.milestones, "first.md");
  fs.writeFileSync(file, "# MS1: First\n");
  const original = fs.statSync(file);
  const index = new ProjectDocumentIndex(root, paths, { watch: false });
  try {
    const view = readIndexedPlanning(project, index, [], options);
    assert.equal(view.diagnostics[0]?.code, "missing_document");
    assert.ok(view.nodes[0]?.diagnostics.some((entry) => entry.code === "missing_document"));
    assert.equal(fs.existsSync(path.join(root, ".sovrel")), false);
    assert.equal(fs.statSync(file).mtimeMs, original.mtimeMs);
    const node = view.nodes[0] as PlanningNode;
    assert.equal(localEvidenceAvailable(root, "first.md", node), true);
    for (const locator of ["https://example.com", "../secret", "%2e%2e/secret", "C:/secret", "first.md#x"]) {
      assert.equal(localEvidenceAvailable(root, locator, node), false);
    }
  } finally {
    index.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
