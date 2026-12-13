import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseIssueMarkdown } from "../src/pm/frontmatter.js";

const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const adrPath = path.join(repoRoot, "docs", "adr", "0030-second-wave-project-management-contract.md");
const designPath = path.join(repoRoot, "docs", "ai-agent-workspace-design.md");
const adr = fs.readFileSync(adrPath, "utf8");
const design = fs.readFileSync(designPath, "utf8");

interface PmContract {
  version: number;
  crossProjectRef: string;
  legacySources: string[];
  legacyStatuses: string[];
  additiveStatuses: string[];
  workItemTypes: string[];
  trackerInstances: { markdown: string; github: string };
  artifactVersionId: string;
  artifactVersionRef: string;
  executionStates: string[];
  krStates: string[];
  acceptanceStates: string[];
  fieldOwners: Record<string, string>;
  archiveInterfaces: Record<string, string>;
  issueOwners: Record<string, string>;
}

function contractIndex(): PmContract {
  const match = /```json pm-contract-v2\r?\n([\s\S]*?)\r?\n```/.exec(adr);
  assert.ok(match?.[1], "ADR 0030 must contain one pm-contract-v2 JSON block");
  return JSON.parse(match[1]) as PmContract;
}

function firstMarkdownSample(): string {
  const match = /```markdown\r?\n([\s\S]*?)\r?\n```/.exec(adr);
  assert.ok(match?.[1], "ADR 0030 must contain the lightweight Markdown sample");
  return match[1];
}

function firstYamlSample(): string {
  const match = /```yaml\r?\n([\s\S]*?)\r?\n```/.exec(adr);
  assert.ok(match?.[1], "ADR 0030 must contain the lightweight YAML sample");
  return match[1];
}

function canonicalRef(
  projectId: string,
  kind: string,
  instanceOrScope: string,
  nativeRef: string,
): string {
  return `sovrel-ref:v1:${JSON.stringify([projectId, kind, instanceOrScope, nativeRef])}`;
}

test("ADR 0030 indexes every second-wave issue and freezes additive state vocabulary", () => {
  const contract = contractIndex();
  assert.equal(contract.version, 2);
  assert.equal(contract.crossProjectRef, "sovrel-ref:v1");
  assert.deepEqual(contract.legacySources, ["project-v2", "legacy-pm-v1", "default"]);
  assert.deepEqual(
    contract.legacyStatuses,
    ["backlog", "ready", "in_progress", "review", "blocked", "done"],
  );
  assert.deepEqual(contract.additiveStatuses, ["inbox", "cancelled"]);
  assert.deepEqual(contract.workItemTypes, ["epic", "feature", "bug", "chore", "doc", "task"]);
  assert.deepEqual(contract.trackerInstances, {
    markdown: "markdown",
    github: "github:<owner>/<repo>",
  });
  assert.equal(contract.artifactVersionId, "artifact-version_<uuid>");
  assert.equal(
    contract.artifactVersionRef,
    'sovrel-ref:v1:["<projectId>","artifact-version","<artifactId>","<artifactVersionId>"]',
  );
  assert.deepEqual(contract.executionStates, [
    "waiting_approval",
    "queued",
    "running",
    "blocked",
    "disconnected",
    "outcome_unknown",
    "failed",
    "completed",
  ]);
  assert.deepEqual(contract.krStates, ["unmeasured", "measured", "invalid"]);
  assert.deepEqual(contract.acceptanceStates, ["pending", "accepted", "rejected", "revoked"]);

  const expectedIssues = Array.from({ length: 26 }, (_, index) => String(248 + index));
  assert.deepEqual(Object.keys(contract.issueOwners).sort(), expectedIssues);
  for (const issue of expectedIssues) {
    assert.ok(contract.issueOwners[issue]?.trim(), `Issue #${issue} must have an owner`);
    assert.ok(adr.includes(`#${issue}`), `ADR must reference Issue #${issue}`);
  }
});

test("ADR 0030 keeps one writer per authoritative fact and separates all lifecycle models", () => {
  const contract = contractIndex();
  assert.deepEqual(Object.keys(contract.fieldOwners), [
    "logicalProjectId",
    "projectArchiveState",
    "projectSemantics",
    "operationalPmConfig",
    "activeMarkdownSource",
    "workItemContent",
    "workItemStatus",
    "workItemArchiveOverlay",
    "githubProjectsFields",
    "githubIssuePointer",
    "krMeasurement",
    "runHistory",
    "artifactContent",
    "artifactIndex",
    "pluginAuthorization",
    "gitHubCredentials",
  ]);

  for (const [field, owner] of Object.entries(contract.fieldOwners)) {
    assert.ok(owner.trim(), `${field} must have a writer`);
  }
  assert.equal(contract.fieldOwners.workItemContent, contract.fieldOwners.workItemStatus);
  assert.notEqual(contract.fieldOwners.workItemStatus, contract.fieldOwners.runHistory);
  assert.notEqual(contract.fieldOwners.krMeasurement, contract.fieldOwners.workItemStatus);
  assert.notEqual(
    contract.fieldOwners.projectArchiveState,
    contract.fieldOwners.projectSemantics,
  );
  assert.notEqual(
    contract.fieldOwners.workItemArchiveOverlay,
    contract.fieldOwners.workItemContent,
  );
  assert.equal(contract.fieldOwners.gitHubCredentials, "host-gh-only");
  assert.deepEqual(contract.archiveInterfaces, { project: "249", workItem: "253" });

  for (const heading of [
    "### 5.1 WorkItem lifecycle",
    "### 5.2 Execution lifecycle",
    "### 5.3 KR measurement",
    "### 5.4 Acceptance",
  ]) {
    assert.ok(adr.includes(heading), `missing lifecycle boundary: ${heading}`);
  }
});

test("ADR 0030 lightweight sample is a valid v1-compatible Markdown card", () => {
  const sample = firstMarkdownSample();
  const parsed = parseIssueMarkdown(sample, "fallback", "fallback");
  assert.equal(parsed.malformed, false);
  assert.equal(parsed.meta.id, "MD-001");
  assert.equal(parsed.meta.type, "feature");
  assert.equal(parsed.meta.status, "ready");
  assert.equal(parsed.meta.githubIssue, null);
  assert.deepEqual(parsed.meta.dependsOn, []);
  assert.deepEqual(parsed.meta.labels, ["notes"]);
  assert.deepEqual(parsed.dod, [
    { checked: false, text: "The note exists in the project." },
    { checked: false, text: "The source is recorded." },
  ]);
});

test("ADR 0030 project sample has one semantic source and no duplicated operational fields", () => {
  const sample = firstYamlSample();
  assert.equal((sample.match(/^projectId:/gm) ?? []).length, 1);
  assert.doesNotMatch(sample, /^mode:/m);
  assert.doesNotMatch(sample, /^tracker:/m);
  assert.doesNotMatch(sample, /^\s+mdRoot:/m);
  assert.doesNotMatch(sample, /^\s+roadmapPath:/m);
  assert.equal((sample.match(/^\s+roadmap:/gm) ?? []).length, 1);
});

test("ADR 0030 preserves every legacy status without automatic transition", () => {
  const contract = contractIndex();
  for (const status of contract.legacyStatuses) {
    const sample = [
      "---",
      "id: MD-777",
      "title: Compatibility fixture",
      "type: feature",
      `status: ${status}`,
      "priority: p2",
      "ownerFiles: []",
      "dependsOn: []",
      "---",
      "",
      "Legacy card body",
    ].join("\n");
    const parsed = parseIssueMarkdown(sample, "MD-777", "Compatibility fixture");
    assert.equal(parsed.meta.status, status);
    assert.equal(parsed.body, "Legacy card body");
  }
});

test("ADR 0030 cross-project refs remain distinct for same-named tasks", () => {
  const projectA = "0f4f96a6-6b65-4b3a-9d6d-46c13af08b3e";
  const projectB = "9a2c10d4-0a7e-4f5d-9d1e-d3e02ce1f734";
  const refA = canonicalRef(projectA, "work-item", "markdown", "MD-001");
  const refB = canonicalRef(projectB, "work-item", "markdown", "MD-001");
  const githubA = canonicalRef(projectA, "work-item", "github:owner/repo-a", "#12");
  const githubB = canonicalRef(projectB, "work-item", "github:owner/repo-b", "#12");
  const versionRef = canonicalRef(
    projectB,
    "artifact-version",
    "artifact_019d0001",
    "artifact-version_019d0002",
  );
  assert.notEqual(refA, refB);
  assert.notEqual(githubA, githubB);
  assert.deepEqual(JSON.parse(refA.slice("sovrel-ref:v1:".length)), [
    projectA,
    "work-item",
    "markdown",
    "MD-001",
  ]);
  assert.deepEqual(JSON.parse(githubA.slice("sovrel-ref:v1:".length)), [
    projectA,
    "work-item",
    "github:owner/repo-a",
    "#12",
  ]);
  assert.deepEqual(JSON.parse(versionRef.slice("sovrel-ref:v1:".length)), [
    projectB,
    "artifact-version",
    "artifact_019d0001",
    "artifact-version_019d0002",
  ]);
  assert.ok(adr.includes(refA));
  assert.ok(adr.includes(refB));
  assert.ok(adr.includes(versionRef));
});

test("ADR 0030 compares every delivered M5 issue with its second-wave migration owner", () => {
  for (let issue = 217; issue <= 226; issue++) {
    assert.ok(adr.includes(`| \`#${issue}\``), `missing delivered-issue row: #${issue}`);
  }
  assert.ok(adr.includes("| Delivered issue | Existing implementation |"));
});

test("ADR 0030 freezes compatibility, rollback, and recoverable error evidence", () => {
  const requiredFragments = [
    "performs no write",
    "409 config_source_conflict",
    "409 config_source_ambiguous",
    "409 revision_conflict",
    "409 ambiguous_reference",
    "host_offline",
    "tracker_unavailable",
    "operation_outcome_unknown",
    "rollback",
    "unknown frontmatter keys",
    "BOM, CRLF versus LF",
    "There is no batch migration in `#248`",
  ];
  for (const fragment of requiredFragments) {
    assert.ok(adr.includes(fragment), `missing contract fragment: ${fragment}`);
  }

  for (const scenario of [
    "Open a v1 project with no `project.yaml`",
    "Two checkouts contain a v2 definition",
    "Same name and same `MD-001` in two projects",
    "Edit a card with unknown keys and CRLF",
    "Host goes offline during an execution",
    "Agent run ends with `completed`",
    "Remote issue is deleted",
    "Roll back upgrade",
    "Archive Project",
    "Archive WorkItem",
    "Delete Sovrel Project",
  ]) {
    assert.ok(adr.includes(scenario), `missing compatibility walkthrough: ${scenario}`);
  }
  assert.ok(adr.includes("| Scenario | Required result | Owner and interface boundary |"));
  assert.ok(adr.includes("artifact-version_019d0002"));
});

test("architecture design indexes ADR 0030 and its second-wave boundaries", () => {
  assert.ok(design.includes("adr/0030-second-wave-project-management-contract.md"));
  for (const fragment of [
    "逻辑 `projectId`",
    "字段唯一写入方",
    "任务状态、运行状态、KR 测量和人工验收是四类独立事实",
    "旧项目打开零写入",
  ]) {
    assert.ok(design.includes(fragment), `architecture index is missing: ${fragment}`);
  }
});
