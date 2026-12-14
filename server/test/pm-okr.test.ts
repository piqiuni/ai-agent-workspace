import assert from "node:assert/strict";
import test from "node:test";
import { calculateMetric } from "../src/pm/okr/measurement.js";
import { appendEvidence, parseEvidence } from "../src/pm/okr/evidence.js";
import { parseOkrDocument } from "../src/pm/okr/parser.js";
import type { OkrEvidence } from "../src/pm/okr/types.js";

const source = "# 2027 Q1 OKR\r\n\r\n## OBJ-01 Retrieval\r\n\r\n- KR-01 Improve quality\r\n  - baseline: 300\r\n  - target: 100\r\n  - current: null\r\n  - unit: count\r\n  - kind: decreasing\r\n  - source: eval/run-12\r\n  - dependsOn:\r\n    - 'sovrel-ref:v1:[\"p\",\"work-item\",\"markdown\",\"MD-001\"]'\r\n    - 'sovrel-ref:v1:[\"other\",\"work-item\",\"markdown\",\"MD-001\"]'\r\n\r\nUnknown prose remains.\r\n";
const event = (overrides: Partial<OkrEvidence> = {}): OkrEvidence => ({
  projectId: "p", cycle: "2027-Q1", krId: "KR-01", eventId: "e1",
  timestamp: "2027-01-12T10:00:00Z", source: "eval/run-13", action: "measurement", value: 200, unit: "count",
  ...overrides,
});
const parse = (content = source, projectId = "p") => parseOkrDocument({ projectId, relativePath: "docs/okr/2027-Q1.md", content });
const kr = (content = source, projectId = "p") => parse(content, projectId).objectives[0]!.keyResults[0]!;

test("metric table preserves ratios and clamps display across metric kinds", () => {
  for (const [kind, baseline, target, current, ratio, percentage] of [
    ["decreasing", 300, 100, 200, 0.5, 50],
    ["count", 0, 10, 15, 1.5, 100],
    ["percent", 60, 80, 50, -0.5, 0],
    ["manual", 0, 1, 0.75, 0.75, 75],
    ["milestone", 0, 4, 1, 0.25, 25],
    ["boolean", false, true, true, 1, 100],
  ] as const) {
    const result = calculateMetric({ kind, baseline, target, current });
    assert.equal(result.state, "measured");
    assert.equal(result.ratio, ratio);
    assert.equal(result.percentage, percentage);
  }
  assert.equal(calculateMetric({ kind: "count", baseline: 1, target: 1, current: 1 }).state, "invalid");
  assert.equal(calculateMetric({ kind: "count", baseline: 0, target: 1, current: 1, unit: "count", currentUnit: "ms" }).state, "invalid");
  assert.equal(calculateMetric({ kind: "count", baseline: 0, target: 1, current: null }).state, "unmeasured");
});

test("ADR list grammar and skeleton headings remain unmeasured without changing bytes", () => {
  const item = kr();
  assert.equal(item.measurement.state, "unmeasured");
  assert.equal(item.dependsOn.length, 2);
  assert.equal(item.reference, 'sovrel-ref:v1:["p","kr","okr:2027-Q1","KR-01"]');
  const skeleton = parse("# Example objective\n\n## O-EXAMPLE\n\n### KR-EXAMPLE\n\nDefine a measurable outcome.\n");
  assert.equal(skeleton.objectives[0]!.keyResults[0]!.measurement.state, "unmeasured");
  assert.equal(parse().digest, parse().digest);
});

test("append-only corrections, revocation and duplicate events preserve original prose", () => {
  const first = appendEvidence(source, event());
  assert.ok(first.content.startsWith(source));
  assert.equal(kr(first.content).measurement.percentage, 50);
  assert.deepEqual(appendEvidence(first.content, event()), { content: first.content, appended: false });
  assert.throws(() => appendEvidence(first.content, event({ value: 201 })), /different content/);
  const corrected = appendEvidence(first.content, event({ eventId: "e2", action: "correction", supersedes: "e1", value: 100 })).content;
  assert.equal(kr(corrected).measurement.percentage, 100);
  const revocation = event({ eventId: "e3", action: "revoke", supersedes: "e2" });
  delete revocation.value;
  const revoked = appendEvidence(corrected, revocation).content;
  assert.equal(kr(revoked).measurement.state, "unmeasured");
  assert.equal(kr(revoked).evidence.length, 3);
  assert.throws(() => appendEvidence(revoked, { ...revocation, eventId: "e4", supersedes: "e1" }), /not active/);
});

test("same IDs across projects and quarters do not leak measurements", () => {
  const content = appendEvidence(source, event()).content;
  assert.equal(kr(content, "other").measurement.state, "unmeasured");
  const differentQuarter = appendEvidence(source, event({ cycle: "2027-Q2" })).content;
  assert.equal(kr(differentQuarter).measurement.state, "unmeasured");
  assert.equal(kr(source.replace("current: null", "current: 200")).measurement.percentage, 50);
});

test("malformed metrics, unknown evidence fields and duplicate IDs are diagnosed", () => {
  assert.equal(kr(source.replace("current: null", "current: NaN")).measurement.state, "invalid");
  const malformed = source + '\n```sovrel-okr-evidence\n{"bad":true}\n```\n';
  assert.ok(parseEvidence(malformed).diagnostics.length);
  assert.throws(() => appendEvidence(malformed, event()), /diagnostics/);
  const duplicate = source + "\n- KR-01 duplicate\n";
  assert.ok(parse(duplicate).diagnostics.includes("duplicate_kr:KR-01"));
  const code = source + "\n```markdown\n- KR-02 should not parse\n```\n";
  assert.equal(parse(code).objectives[0]!.keyResults.length, 1);
});

test("fenced examples cannot supply cycles, KRs or evidence and conflicting cycles diagnose", () => {
  const example = "````markdown\n# 2028 Q2 OKR\n```\n## O-FAKE\n- KR-FAKE sample\n```sovrel-okr-evidence\n"
    + JSON.stringify(event()) + "\n```\n````\n";
  const parsed = parse(example + source);
  assert.equal(parsed.cycle, "2027-Q1");
  assert.equal(parsed.objectives.length, 1);
  assert.equal(parsed.objectives[0]!.keyResults[0]!.measurement.state, "unmeasured");
  assert.deepEqual(parseEvidence(example).events, []);
  assert.ok(parse(source + "\ncycle: 2027-Q2\n").diagnostics.includes("conflicting_cycles"));
});

test("section boundaries and ordinary prose cannot replace structured fields", () => {
  assert.equal(kr(source + "\ncurrent: 100\nsource: invented\n").current, null);
  assert.equal(kr(source + "\n## Notes\n- current: 100\n").current, null);
  assert.equal(kr(source + "\n#### Notes\n- current: 100\n").current, null);
  const manual = kr(source.replace("kind: decreasing", "kind: manual").replace("unit: count", "unit: percent"));
  assert.equal(manual.kind, "manual");
});
