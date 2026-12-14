import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-okr-service-"));
process.env.CODEX_HUB_DATA = path.join(root, "data");
const db = await import("../src/db.js");
const bindings = await import("../src/db/pmBindings.js");
const yaml = await import("../src/pm/projectDefinitionYaml.js");
const service = await import("../src/pm/okr/service.js");
const registry = await import("../src/pm/documentIndexRegistry.js");
const opened: Array<[string, string]> = [];
after(() => {
  for (const [user, project] of opened) registry.closeProjectDocumentIndex(user, project);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* SQLite can remain open on Windows. */ }
});
function setup(id: string, custom = false) {
  const repo = path.join(root, id);
  fs.mkdirSync(repo);
  const userId = `u-${id}`, workspaceId = `w-${id}`, hostId = `h-${id}`;
  db.createUser({ id: userId, username: id, passwordHash: "test", role: "admin" });
  db.insertHost(userId, hostId, { name: "local", kind: "local", enabled: true });
  db.insertProject(userId, id, id);
  db.insertWorkspace({ id: workspaceId, userId, projectId: id, hostId, cwd: repo, branch: null, kind: "checkout", parentWorkspaceId: null });
  db.savePathMapping({
    userId, hostId, workspaceId, localRoot: repo, hostRoot: repo, state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: os.homedir(), verifiedAt: Date.now(), errorCode: null, error: null,
  });
  bindings.setProjectDefinitionWorkspace(userId, id, workspaceId);
  if (custom) {
    fs.mkdirSync(path.join(repo, ".sovrel"));
    fs.writeFileSync(path.join(repo, ".sovrel/project.yaml"), yaml.serializeProjectYaml({
      schemaVersion: 2, projectId: id, name: id, areas: [], goals: [],
      documentPaths: yaml.defaultDocumentPaths({ okr: "planning/outcomes" }),
    }));
  }
  opened.push([userId, id]);
  return { repo, userId, projectId: id };
}
test("legacy GET never creates Markdown directories or config", () => {
  const f = setup("legacy");
  assert.equal(service.getProjectOkr(f.userId, f.projectId).documents.length, 0);
  assert.deepEqual(fs.readdirSync(f.repo), []);
});
test("custom path append is fenced, revision protected, idempotent and preserves history", () => {
  const f = setup("custom", true);
  const relative = "planning/outcomes/q1.md";
  const absolute = path.join(f.repo, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const original = "# 2027 Q1 OKR\r\n## O-01 Objective\r\n### KR-01 Result\r\n- baseline: 300\r\n- target: 100\r\n- current: null\r\n- kind: decreasing\r\n";
  fs.writeFileSync(absolute, original);
  const doc = service.getProjectOkr(f.userId, f.projectId).documents[0]!;
  const event = {
    projectId: f.projectId, cycle: "2027-Q1", krId: "KR-01", eventId: "one",
    timestamp: "2027-01-01T00:00:00Z", source: "eval/1", action: "measurement" as const, value: 200,
  };
  const input = { path: relative, expectedDigest: doc.digest, event };
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, { ...input, expectedDigest: "stale" }), { code: "revision_conflict" });
  assert.equal(fs.readFileSync(absolute, "utf8"), original);
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, { ...input, path: "../outside.md" }), { code: "path_forbidden" });
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, { ...input, event: { ...event, projectId: "other" } }), { code: "okr_identity_mismatch" });
  const saved = service.appendProjectOkrEvidence(f.userId, f.projectId, input);
  assert.equal(saved.document.objectives[0]!.keyResults[0]!.measurement.percentage, 50);
  assert.ok(fs.readFileSync(absolute, "utf8").startsWith(original));
  const timestamp = fs.statSync(absolute).mtimeMs;
  const retry = { ...input, expectedDigest: saved.document.digest };
  assert.equal(service.appendProjectOkrEvidence(f.userId, f.projectId, retry).appended, false);
  assert.equal(fs.statSync(absolute).mtimeMs, timestamp);
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, { ...retry, event: { ...event, value: 201 } }), { code: "idempotency_conflict" });
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "escape.md"), original);
  fs.symlinkSync(outside, path.join(f.repo, "planning/outcomes/link"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, { ...retry, path: "planning/outcomes/link/escape.md" }));
  fs.writeFileSync(absolute, original + "\n### KR-01 Duplicate\n");
  const duplicated = service.getProjectOkr(f.userId, f.projectId);
  assert.ok(duplicated.diagnostics.some((value) => value.startsWith("duplicate_kr_identity:")));
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, {
    ...input, expectedDigest: duplicated.documents[0]!.digest,
  }), { code: "okr_identity_mismatch" });
  fs.writeFileSync(absolute, original);
  fs.writeFileSync(path.join(path.dirname(absolute), "duplicate.md"), original);
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, input), { code: "okr_scan_incomplete" });
  fs.unlinkSync(path.join(path.dirname(absolute), "duplicate.md"));
  fs.writeFileSync(path.join(path.dirname(absolute), "oversized.md"), "x".repeat(512 * 1024 + 1));
  const incomplete = service.getProjectOkr(f.userId, f.projectId);
  assert.ok(incomplete.diagnostics.some((value) => value.startsWith("unreadable:")));
  assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, input), { code: "okr_scan_incomplete" });
  assert.equal(fs.readFileSync(absolute, "utf8"), original);
});

test("invalid sibling KR diagnostics reject evidence without changing file bytes or mtime", () => {
  const f = setup("invalid", true);
  const relative = "planning/outcomes/q1.md";
  const absolute = path.join(f.repo, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  for (const invalid of ["- current: NaN\n", "- baseline: 1\n- target: 1\n- current: 1\n",
    "- baseline: 0\n- target: 1\n- current: 1\n- unit: count\n- currentUnit: ms\n"]) {
    const content = "# 2027 Q1 OKR\n## O-01 Objective\n### KR-GOOD Result\n- baseline: 0\n- target: 1\n- current: null\n### KR-BAD Invalid\n" + invalid;
    fs.writeFileSync(absolute, content);
    const stat = fs.statSync(absolute);
    const read = service.getProjectOkr(f.userId, f.projectId);
    assert.ok(read.diagnostics.some((diagnostic) => diagnostic.includes("KR-BAD:")));
    assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, {
      path: relative, expectedDigest: read.documents[0]!.digest,
      event: { projectId: f.projectId, cycle: "2027-Q1", krId: "KR-GOOD", eventId: "one",
        timestamp: "2027-01-01T00:00:00Z", source: "eval/1", action: "measurement", value: 1 },
    }), { code: "okr_identity_mismatch" });
    assert.equal(fs.readFileSync(absolute, "utf8"), content);
    assert.equal(fs.statSync(absolute).mtimeMs, stat.mtimeMs);
  }
});

test("candidate invalid measurements reject before write and preserve source bytes", () => {
  const f = setup("candidate", true);
  const relative = "planning/outcomes/q1.md";
  const absolute = path.join(f.repo, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  for (const [kind, unit, value, eventUnit] of [
    ["boolean", undefined, 3, undefined],
    ["count", "count", 3, "ms"],
  ] as const) {
    const unitLine = unit ? `- unit: ${unit}\n` : "";
    const content = `# 2027 Q1 OKR\n## O-01 Objective\n### KR-01 Result\n- baseline: ${kind === "boolean" ? "false" : "0"}\n- target: ${kind === "boolean" ? "true" : "10"}\n- current: null\n- kind: ${kind}\n${unitLine}`;
    fs.writeFileSync(absolute, content);
    const read = service.getProjectOkr(f.userId, f.projectId);
    assert.equal(read.diagnostics.length, 0);
    const stat = fs.statSync(absolute);
    assert.throws(() => service.appendProjectOkrEvidence(f.userId, f.projectId, {
      path: relative, expectedDigest: read.documents[0]!.digest,
      event: { projectId: f.projectId, cycle: "2027-Q1", krId: "KR-01", eventId: `invalid-${kind}`,
        timestamp: "2027-01-01T00:00:00Z", source: "manual", action: "measurement", value,
        ...(eventUnit ? { unit: eventUnit } : {}) },
    }), { code: "okr_evidence_invalid" });
    assert.equal(fs.readFileSync(absolute, "utf8"), content);
    assert.equal(fs.statSync(absolute).mtimeMs, stat.mtimeMs);
  }
});
