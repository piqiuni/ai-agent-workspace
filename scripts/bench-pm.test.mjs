import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { canonicalItem, generateDataset, hashTree, taskSource, treeDigest } from "./bench-pm-dataset.mjs";

test("Windows sampler cancels its startup deadline before serving process queries",
  { skip: process.platform !== "win32", timeout: 25000 }, async () => {
    const { createProcessSampler } = await import("./bench-wp12-gateway.mjs");
    const originalSet = globalThis.setTimeout, originalClear = globalThis.clearTimeout;
    const startupTimers = new Set(), cancelledTimers = new Set();
    globalThis.setTimeout = (callback, milliseconds, ...args) => {
      const timer = originalSet(callback, milliseconds, ...args);
      if (milliseconds === 15000) startupTimers.add(timer);
      return timer;
    };
    globalThis.clearTimeout = timer => {
      cancelledTimers.add(timer);
      return originalClear(timer);
    };
    let sampler;
    try {
      sampler = createProcessSampler();
      const rows = await sampler.query([{ pid: process.pid }]);
      assert.ok(rows.some(row => row.pid === process.pid));
      assert.equal(startupTimers.size, 1);
      assert.ok([...startupTimers].every(timer => cancelledTimers.has(timer)),
        "A live startup timer could discard a later pending query");
      const second = await sampler.query([{ pid: process.pid }]);
      assert.ok(second.some(row => row.pid === process.pid));
    } finally {
      globalThis.setTimeout = originalSet;
      globalThis.clearTimeout = originalClear;
      await sampler?.close();
    }
  });

test("PM fixture rebuilds independently with identical bytes, identities and no Git", () => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), "pm-rebuild-a-")), fs.mkdtempSync(path.join(os.tmpdir(), "pm-rebuild-b-"))];
  try {
    const manifests = roots.map(root => generateDataset(root, { projects: 2, tasksPerProject: 8 }));
    assert.deepEqual(manifests[0], manifests[1]);
    assert.deepEqual(hashTree(roots[0]), hashTree(roots[1]));
    assert.equal(treeDigest(hashTree(roots[0])), treeDigest(hashTree(roots[1])));
    assert.notEqual(manifests[0].projects[0].refs[0], manifests[0].projects[1].refs[0]);
    assert.equal(fs.existsSync(path.join(roots[0], "project-001/.git")), false);
    assert.match(taskSource(0, 0), /^\uFEFF---\r\n/);
  } finally {
    roots.forEach(root => fs.rmSync(root, { recursive: true, force: true }));
  }
});

test("two legacy/no-Git rebuilds read without writes, preserve external edits and reject stale drafts", async () => {
  const { MarkdownTrackerAdapter } = await import("../server/src/pm/markdownAdapter.ts");
  const { readProjectDefinitionSource } = await import("../server/src/pm/projectDefinitionConfig.ts");
  const { ProjectDocumentIndex } = await import("../server/src/pm/documentIndex.ts");
  const { defaultDocumentPaths } = await import("../server/src/pm/projectDefinitionYaml.ts");
  const references = [];
  for (let round = 0; round < 2; round++) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-compat-round-"));
    const manifest = generateDataset(root, { projects: 2, tasksPerProject: 6, legacy: true });
    const before = hashTree(root);
    try {
      const refs = [];
      for (const project of manifest.projects) {
        const projectRoot = path.join(root, project.directory);
        const source = readProjectDefinitionSource(projectRoot, { id: project.projectId, name: "Legacy" });
        assert.equal(source.source, "legacy-pm-v1");
        const adapter = new MarkdownTrackerAdapter(projectRoot);
        const items = await adapter.listItems();
        assert.deepEqual(items.map(item => item.status), ["ready", "backlog", "in_progress", "review", "blocked", "done"]);
        refs.push(...items.map(item => canonicalItem(project.projectId, item.ref)));
        const index = new ProjectDocumentIndex(projectRoot, defaultDocumentPaths(), { watch: false });
        try {
          const initial = index.snapshot();
          index.recover();
          assert.deepEqual(index.snapshot().documents.map(doc => [doc.path, doc.digest, doc.references]),
            initial.documents.map(doc => [doc.path, doc.digest, doc.references]));
        } finally { index.close(); }
      }
      assert.deepEqual(hashTree(root), before, "opening legacy and rebuilding metadata writes zero source bytes");
      references.push(refs);
      const first = manifest.projects[0];
      const repo = path.join(root, first.directory);
      const adapter = new MarkdownTrackerAdapter(repo);
      const original = await adapter.getItem("MD-001");
      const file = path.join(repo, original.sourcePath);
      const external = fs.readFileSync(file, "utf8").replace("User-owned prose:", "External user prose:");
      fs.writeFileSync(file, external);
      const afterExternal = hashTree(root);
      await assert.rejects(adapter.updateItem("MD-001", { status: "review", expectedDigest: original.contentDigest }),
        { code: "revision_conflict" });
      assert.deepEqual(hashTree(root), afterExternal, "stale editor cannot overwrite external content");
      const current = await adapter.getItem("MD-001");
      await adapter.updateItem("MD-001", { status: "review", expectedDigest: current.contentDigest });
      const expected = external.replace("status: ready #", "status: review #");
      assert.equal(fs.readFileSync(file, "utf8"), expected, "BOM, CRLF, unknown YAML, body and receipts remain exact");
      // Explicit rollback is allowed only while current bytes still match the operation receipt.
      assert.equal(fs.readFileSync(file, "utf8"), expected);
      fs.writeFileSync(file, external);
      assert.deepEqual(hashTree(root), afterExternal);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
  assert.deepEqual(references[0], references[1], "rebuilding does not mint new identities");
});

test("mock GitHub conditional evidence append fails closed without a write or real account", async () => {
  const { GitHubGhAdapter } = await import("../server/src/pm/githubGhAdapter.ts");
  const calls = [];
  const adapter = new GitHubGhAdapter({
    githubRepo: "fixture/sanitized", runner: async args => {
      calls.push([...args]);
      if (args[0] === "issue" && args[1] === "view") return {
        stdout: JSON.stringify({ number: 1, title: "Remote", body: "User prose\n- [ ] Review\n",
          state: "OPEN", labels: [], milestone: null, updatedAt: "2026-12-01T00:00:00Z",
          url: "https://github.com/fixture/sanitized/issues/1" }), stderr: "", exitCode: 0,
      };
      throw new Error("Unexpected external command");
    },
  });
  await assert.rejects(adapter.appendComment("#1", "Unsaved evidence", { expectedUpdatedAt: 1 }),
    { status: 409 });
  assert.ok(calls.every(args => !["create", "edit", "close", "comment"].includes(args[1])));
});
