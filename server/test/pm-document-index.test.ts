import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ProjectDocumentIndex } from "../src/pm/documentIndex.js";
import { defaultDocumentPaths } from "../src/pm/projectDefinitionYaml.js";

test("incremental index isolates projects, coalesces atomic saves and rebuilds identically", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-index-"));
  const a = path.join(root, "a");
  const b = path.join(root, "b");
  for (const repo of [a, b]) fs.mkdirSync(path.join(repo, ".sovrel/issues"), { recursive: true });
  const file = path.join(a, ".sovrel/issues/task.md");
  fs.writeFileSync(file, "# First\n[Plan](../../docs/roadmap.md)\n");
  fs.writeFileSync(path.join(b, ".sovrel/issues/task.md"), "# Other\n");
  const index = new ProjectDocumentIndex(a, defaultDocumentPaths(), { watch: false, debounceMs: 10 });
  const other = new ProjectDocumentIndex(b, defaultDocumentPaths(), { watch: false });
  try {
    assert.equal(index.snapshot().documents[0]?.title, "First");
    assert.equal(other.snapshot().documents[0]?.title, "Other");
    assert.deepEqual(index.snapshot().documents[0]?.references, ["../../docs/roadmap.md"]);
    const initial = index.snapshot();
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, "# Replaced\n");
    fs.renameSync(tmp, file);
    for (let i = 0; i < 20; i++) index.notify();
    await delay(50);
    const changed = index.snapshot(initial.revision);
    assert.equal(changed.scans, initial.scans + 1);
    assert.equal(changed.invalidated, true);
    assert.deepEqual(changed.changes, [{ path: ".sovrel/issues/task.md", kind: "changed" }]);
    assert.equal(other.snapshot().documents[0]?.title, "Other");
    const incremental = index.snapshot().documents;
    index.recover();
    assert.deepEqual(index.snapshot().documents, incremental);
    assert.equal(index.snapshot().revision, changed.revision);
    fs.renameSync(file, path.join(path.dirname(file), "renamed.md"));
    index.notify();
    await delay(40);
    assert.equal(index.snapshot().documents[0]?.path, ".sovrel/issues/renamed.md");
    fs.rmSync(path.join(path.dirname(file), "renamed.md"));
    index.recover();
    assert.equal(index.snapshot().documents.length, 0);
    fs.writeFileSync(file, "# Recreated after checkout\n");
    index.recover();
    assert.equal(index.snapshot().documents[0]?.title, "Recreated after checkout");
  } finally {
    index.close();
    other.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("digest recovery detects dropped events and equal-size preserved-mtime writes; bounds paths and releases watchers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pm-index-recovery-"));
  fs.mkdirSync(path.join(root, ".sovrel/issues"), { recursive: true });
  fs.mkdirSync(path.join(root, ".sovrel/issues/dist"));
  fs.writeFileSync(path.join(root, ".sovrel/issues/dist/generated.md"), "# Hidden");
  const file = path.join(root, ".sovrel/issues/task.md");
  fs.writeFileSync(file, "# Before");
  const index = new ProjectDocumentIndex(root, defaultDocumentPaths(), { recoveryMs: 60_000 });
  try {
    const before = index.snapshot();
    const stat = fs.statSync(file);
    fs.writeFileSync(file, "# After!");
    fs.utimesSync(file, stat.atime, stat.mtime);
    index.recover();
    const after = index.snapshot(before.revision);
    assert.equal(after.documents.length, 1);
    assert.equal(after.documents[0]?.title, "After!");
    assert.equal(after.invalidated, true);
    assert.throws(() => index.read("../secret.md"), { code: "path_forbidden" });
    assert.throws(() => index.read(".sovrel/issues/dist/generated.md"), { code: "path_forbidden" });
    assert.throws(() => index.read("package.json"), { code: "path_forbidden" });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pm-index-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "escape.md"), "secret");
      fs.symlinkSync(outside, path.join(root, ".sovrel/issues/escape"), process.platform === "win32" ? "junction" : "dir");
      index.recover();
      assert.equal(index.snapshot().documents.length, 1);
      assert.throws(() => index.read(".sovrel/issues/escape/escape.md"));
    } finally {
      fs.rmSync(path.join(root, ".sovrel/issues/escape"), { force: true, recursive: true });
      fs.rmSync(outside, { force: true, recursive: true });
    }
    index.close();
    assert.equal(index.snapshot().watching, false);
    const scans = index.snapshot().scans;
    index.notify();
    index.recover();
    assert.equal(index.snapshot().scans, scans);
  } finally {
    index.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
