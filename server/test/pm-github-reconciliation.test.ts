import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { claimPromotionIntent, readPromotionIntent, recordPromotionIntent } from "../src/pm/githubPromotionIntent.js";
import { continuePromotionMapping, reconcilePromotionAlias } from "../src/pm/githubReconciliation.js";
import { previewIssueProjectFields, previewProjectFieldMapping, readProjectItemSnapshot } from "../src/pm/githubProjectFields.js";
import { MarkdownTrackerAdapter } from "../src/pm/markdownAdapter.js";
import { promoteMarkdownPhaseToGitHub } from "../src/pm/promote.js";

test("durable claim blocks second create and repo identities do not collide", async () => {
  const root = fs.mkdtempSync(`${os.tmpdir()}/promotion-`);
  try {
    const intent = claimPromotionIntent(root, "p1", "MD-1", "a/repo");
    assert.throws(() => claimPromotionIntent(root, "p1", "MD-1", "a/repo"));
    assert.equal(readPromotionIntent(root, "p1", "MD-1", "a/repo")?.state, "sending");
    assert.equal(readPromotionIntent(root, "p1", "MD-1", "b/repo"), null);
    const known = { ...intent, state: "remote_created" as const, issueRef: "#1", issueUrl: "https://github.com/a/repo/issues/1" };
    recordPromotionIntent(root, known);
    const calls: readonly string[][] = [];
    const result = await reconcilePromotionAlias(known, { runner: async args => {
      (calls as string[][]).push([...args]);
      return { exitCode: 0, stderr: "", stdout: '{"number":1,"url":"https://github.com/b/repo/issues/1"}' };
    } });
    assert.equal(result.state, "remote_repurposed");
    assert.equal(result.mayReplay, false);
    assert.ok(calls.every(args => args[1] === "view"));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("typed bound previews reject invalid numbers/dates, opaque fields and thrown reads", async () => {
  const fields = [{ id: "n", name: "Number", type: "NUMBER" }, { id: "d", name: "Date", type: "DATE" },
    { id: "u", name: "Opaque", type: "ProjectV2Field" }];
  const runner = async (args: readonly string[]) => ({ exitCode: 0, stderr: "", stdout: JSON.stringify(
    args[1] === "field-list" ? { totalCount: 3, fields } : { totalCount: 1, items: [
      { id: "item", content: { url: "https://github.com/a/repo/issues/1" }, number: 1, date: "2024-02-29", opaque: "x" },
    ] }) });
  const invalid = await previewIssueProjectFields("a", 1, "a/repo", "https://github.com/a/repo/issues/1",
    [{ fieldId: "n", value: "abc" }, { fieldId: "d", value: "2026-02-29" }, { fieldId: "u", value: "new" }], { runner });
  assert.deepEqual(invalid.changes.map(change => change.state), ["invalid_value", "invalid_value", "unsupported_type"]);
  const valid = await previewIssueProjectFields("a", 1, "a/repo", "https://github.com/a/repo/issues/1",
    [{ fieldId: "d", value: "2024-02-29" }], { runner });
  assert.equal(valid.changes[0]?.state, "unchanged");
  const down = await previewProjectFieldMapping("a", 1, [], { runner: async () => { throw new Error("disconnect"); } });
  assert.ok(down.diagnostics.includes("unavailable"));
  assert.equal(down.complete, false);
});
test("Project unknown is durable and mapped pointer deletion is never a create preview", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-project-"));
  try {
    const adapter = new MarkdownTrackerAdapter(root);
    const item = await adapter.createItem({ title: "Task" });
    let creates = 0;
    let adds = 0;
    const runner = async (args: readonly string[]) => {
      if (args[0] === "issue") { creates++; return { exitCode: 0, stderr: "", stdout: "https://github.com/a/repo/issues/1" }; }
      adds++; throw new Error("disconnect");
    };
    const options = { githubRepo: "a/repo", projectId: "p", githubProjectNumber: 1 };
    const first = await promoteMarkdownPhaseToGitHub(root, options, { ghRunner: runner });
    assert.equal(first.items[0]?.projectOutcome, "outcome_unknown");
    const second = await promoteMarkdownPhaseToGitHub(root, options, { ghRunner: runner });
    assert.equal(second.items[0]?.projectOutcome, "outcome_unknown");
    assert.equal(creates, 1); assert.equal(adds, 1);
    await adapter.updateItem(item.ref, { githubIssue: null });
    const preview = await promoteMarkdownPhaseToGitHub(root, { ...options, dryRun: true }, { ghRunner: runner });
    assert.equal(preview.items[0]?.action, "failed");
    assert.equal(preview.items[0]?.outcome, "mapped");
    assert.equal(creates, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("physical source cannot be replayed through another project namespace or recovery directory", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-source-"));
  try {
    const adapter = new MarkdownTrackerAdapter(root);
    const item = await adapter.createItem({ title: "Original" });
    let creates = 0;
    const runner = async (args: readonly string[]) => {
      if (args[1] === "create") {
        creates++;
        await adapter.updateItem(item.ref, { title: "Changed" });
        return { exitCode: 0, stdout: "https://github.com/a/repo/issues/1", stderr: "" };
      }
      return { exitCode: 0, stdout: '{"number":1,"url":"https://github.com/a/repo/issues/1"}', stderr: "" };
    };
    await promoteMarkdownPhaseToGitHub(root, { githubRepo: "a/repo" }, { ghRunner: runner });
    const changed = await promoteMarkdownPhaseToGitHub(root, { githubRepo: "a/repo", projectId: "new-id" }, { ghRunner: runner });
    assert.equal(changed.items[0]?.action, "failed");
    assert.equal(creates, 1);
    const other = new MarkdownTrackerAdapter(root, { issuesPath: "other/issues" });
    const otherItem = await other.createItem({ title: "Other" });
    const intent = readPromotionIntent(root, "legacy-local", item.ref, "a/repo")!;
    await assert.rejects(continuePromotionMapping(root, { projectId: "legacy-local", sourceRef: item.ref,
      repository: "a/repo", operationId: intent.operationId, expectedDigest: otherItem.contentDigest!,
      issuesPath: "other/issues" }, { runner }), /source/i);
    assert.equal((await other.getItem(otherItem.ref))?.githubIssue, null);
    const independent = claimPromotionIntent(root, "other-project", otherItem.ref, "a/repo", otherItem.sourcePath!);
    assert.ok(independent.sourcePath?.startsWith("other/"));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("same project and ref in another directory cannot provide a trusted alias or parent", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-parent-"));
  try {
    const first = new MarkdownTrackerAdapter(root);
    await first.createItem({ title: "First parent" });
    const runner = async () => ({ exitCode: 0, stdout: "https://github.com/a/repo/issues/1", stderr: "" });
    await promoteMarkdownPhaseToGitHub(root, { projectId: "p", githubRepo: "a/repo" }, { ghRunner: runner });
    const other = new MarkdownTrackerAdapter(root, { issuesPath: "other/issues" });
    const parent = await other.createItem({ title: "Other parent" });
    await other.updateItem(parent.ref, { githubIssue: "#1" });
    await other.createItem({ title: "Child", parentRef: parent.ref });
    const calls: string[][] = [];
    await promoteMarkdownPhaseToGitHub(root, { projectId: "p", githubRepo: "a/repo", issuesPath: "other/issues" },
      { ghRunner: async args => { calls.push([...args]); return runner(); } }).then(result => {
        assert.equal(result.items.find(item => item.ref === parent.ref)?.aliasState, "unverified");
      });
    const create = calls.find(args => args[1] === "create")!;
    assert.ok(create);
    assert.equal(create.includes("--parent"), false);
    assert.match(create[create.indexOf("--body") + 1]!, /Source Parent Ref: MD-001/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("bound field preview uses remote current values and explicit custom option IDs", async () => {
  const calls: string[][] = [];
  const result = await previewIssueProjectFields("a", 1, "a/repo", "https://github.com/a/repo/issues/7",
    [{ fieldId: "status", value: "review-id" }], { runner: async args => {
      calls.push([...args]);
      return { exitCode: 0, stderr: "", stdout: args[1] === "item-list"
        ? JSON.stringify({ totalCount: 1, items: [{ id: "item1", content: { url: "https://github.com/a/repo/issues/7" }, status: "Review" }] })
        : JSON.stringify({ totalCount: 1, fields: [{ id: "status", name: "Status",
          type: "ProjectV2SingleSelectField", options: [{ id: "review-id", name: "Review" }] }] }) };
    } });
  assert.equal(result.itemId, "item1");
  assert.equal(result.changes[0]?.previousValue, "review-id");
  assert.equal(result.changes[0]?.state, "unchanged");
  assert.equal(result.writes, false);
  assert.ok(calls.every(args => ["field-list", "item-list"].includes(args[1]!)));
});
test("remote receipt survives local conflict, explicit recovery uses fresh identity and CAS without create", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-conflict-"));
  try {
    const adapter = new MarkdownTrackerAdapter(root);
    const item = await adapter.createItem({ title: "Task", body: "Original" });
    let creates = 0;
    const runner = async (args: readonly string[]) => {
      if (args[0] === "issue" && args[1] === "create") {
        creates += 1;
        await adapter.updateItem(item.ref, { title: "External change" });
        return { exitCode: 0, stdout: "https://github.com/a/repo/issues/7", stderr: "" };
      }
      return { exitCode: 0, stdout: '{"number":7,"url":"https://github.com/a/repo/issues/7"}', stderr: "" };
    };
    const first = await promoteMarkdownPhaseToGitHub(root, { githubRepo: "a/repo", projectId: "p" }, { ghRunner: runner });
    assert.equal(first.items[0]?.outcome, "remote_created");
    const intent = readPromotionIntent(root, "p", item.ref, "a/repo")!;
    assert.equal(intent.issueRef, "#7");
    const repeated = await promoteMarkdownPhaseToGitHub(root, { githubRepo: "a/repo", projectId: "p" }, { ghRunner: runner });
    assert.equal(repeated.items[0]?.outcome, "remote_created");
    assert.equal(creates, 1);
    const current = await adapter.getItem(item.ref);
    await assert.rejects(continuePromotionMapping(root, { projectId: "p", sourceRef: item.ref,
      repository: "a/repo", operationId: intent.operationId, expectedDigest: "stale" }, { runner }));
    const mapped = await continuePromotionMapping(root, { projectId: "p", sourceRef: item.ref,
      repository: "a/repo", operationId: intent.operationId, expectedDigest: current!.contentDigest! }, { runner });
    assert.equal(mapped.state, "mapped");
    assert.equal((await adapter.getItem(item.ref))?.title, "External change");
    assert.equal(creates, 1);
    assert.throws(() => recordPromotionIntent(root, { ...mapped, issueRef: "#8", issueUrl: "https://github.com/a/repo/issues/8" }));
    assert.throws(() => claimPromotionIntent(root, "p", item.ref, "b/repo"));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("malformed journals fail closed and incomplete Project snapshots cannot prove absence", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "promotion-invalid-"));
  try {
    claimPromotionIntent(root, "p", "MD-1", "a/repo");
    const directory = path.join(root, ".sovrel", "promotion-intents");
    fs.writeFileSync(path.join(directory, fs.readdirSync(directory)[0]!), "null");
    assert.throws(() => readPromotionIntent(root, "p", "MD-1", "a/repo"),
      (error: unknown) => (error as { status?: number }).status === 409 || /Invalid promotion intent/.test(String(error)));
    const snapshot = await readProjectItemSnapshot("a", 1, "a/repo", "https://github.com/a/repo/issues/7",
      async () => ({ exitCode: 0, stderr: "", stdout: '{"totalCount":2000,"items":[]}' }));
    assert.equal(snapshot.complete, false);
    assert.ok(snapshot.diagnostics.includes("item_unknown"));
    const found = await readProjectItemSnapshot("a", 1, "a/repo", "https://github.com/a/repo/issues/7",
      async () => ({ exitCode: 0, stderr: "", stdout: JSON.stringify({ totalCount: 2, items: [
        { id: "other", content: { url: "https://github.com/b/repo/issues/7" }, status: "Done" },
        { id: "right", content: { url: "https://github.com/a/repo/issues/7" }, status: "Review" },
      ] }) }));
    assert.equal(found.itemId, "right");
    assert.equal(found.values.status, "Review");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test("field mapping previews custom option IDs, missing fields, empty projects, stale and readonly", async () => {
  const result = await previewProjectFieldMapping("a", 1, [
    { fieldId: "status", value: "custom", previousValue: null },
    { fieldId: "deleted", value: "x", previousValue: null },
  ], { now: 60_000, sampledAt: 1, runner: async () => ({ exitCode: 0, stderr: "",
    stdout: '{"totalCount":1,"fields":[{"id":"status","name":"Status","type":"ProjectV2SingleSelectField","options":[{"id":"custom","name":"Review"}]}]}' }) });
  assert.deepEqual(result.changes.map(change => change.state), ["would_change", "field_deleted"]);
  assert.deepEqual(result.diagnostics, ["stale_snapshot", "read_only", "current_values_unverified"]);
  assert.equal(result.writes, false);
  const empty = await previewProjectFieldMapping("a", 1, [], { runner: async () => ({
    exitCode: 0, stdout: '{"fields":[]}', stderr: "" }) });
  assert.equal(empty.fields.length, 0);
  const limited = await previewProjectFieldMapping("a", 1, [], { runner: async () => ({
    exitCode: 1, stdout: "", stderr: "rate limit 429" }) });
  assert.ok(limited.diagnostics.includes("rate_limited"));
});
