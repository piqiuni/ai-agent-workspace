import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { McpSkillsError } from "../src/mcpSkills/fsFence.js";
import { parseIssueMarkdown, toggleDodCheckboxInBody } from "../src/pm/frontmatter.js";
import { MarkdownTrackerAdapter } from "../src/pm/markdownAdapter.js";
import { listProjectPmDocs, readProjectPmDoc } from "../src/pm/roadmapParser.js";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pm-markdown-test-"));

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* ignore cleanup on Windows locks */
  }
});

test("MarkdownTrackerAdapter handles CRUD, DoD toggles, comments, and roadmap phases", async () => {
  const repo = path.join(tempRoot, "repo-crud");
  fs.mkdirSync(path.join(repo, "docs", "specs"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs", "adr"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "docs", "roadmap.md"),
    "# Roadmap\n\n## M5.1: Foundation\n\n## M5.2: UI Integration\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repo, "docs", "specs", "pm-spec.md"), "# PM Spec\n", "utf8");
  fs.writeFileSync(path.join(repo, "docs", "adr", "0029-pm.md"), "# ADR 0029\n", "utf8");

  const adapter = new MarkdownTrackerAdapter(repo);
  const first = await adapter.createItem({
    title: "Implement core bindings",
    type: "feature",
    phase: "M5.1",
    status: "ready",
    priority: "p0",
    ownerFiles: ["server/src/pm/**"],
    dod: [
      { text: "Add unit tests", checked: false },
      { text: "Run typecheck", checked: false },
    ],
  });
  assert.equal(first.id, "MD-001");
  assert.equal(first.sourcePath, ".sovrel/issues/001-implement-core-bindings.md");
  assert.equal(first.dod.length, 2);
  assert.equal(first.dod[0]?.checked, false);

  const second = await adapter.createItem({
    title: "Build Plan UI canvas",
    phase: "M5.2",
    status: "done",
    priority: "p1",
    ownerFiles: ["web/src/views/plan/**"],
  });
  assert.equal(second.id, "MD-002");

  const updated = await adapter.updateItem("MD-001", {
    status: "in_progress",
    dodIndex: 0,
    dodChecked: true,
    githubIssue: "#220",
  });
  assert.equal(updated.status, "in_progress");
  assert.equal(updated.dod[0]?.checked, true);
  assert.equal(updated.dod[1]?.checked, false);
  assert.equal(updated.githubIssue, "#220");

  const commented = await adapter.appendComment("MD-001", "Verified green unit suite.");
  assert.match(commented.body, /## Notes/);
  assert.match(commented.body, /Verified green unit suite\./);
  assert.equal(commented.dod[0]?.checked, true);

  const filtered = await adapter.listItems({ status: "in_progress", search: "bindings" });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0]?.id, "MD-001");

  const phases = await adapter.listPhases();
  assert.equal(phases.length, 2);
  assert.equal(phases[0]?.id, "M5.1");
  assert.equal(phases[0]?.inProgress, 1);
  assert.equal(phases[1]?.id, "M5.2");
  assert.equal(phases[1]?.done, 1);

  const docs = listProjectPmDocs(repo);
  assert.ok(docs.some((d) => d.category === "roadmap" && d.path === "docs/roadmap.md"));
  assert.ok(docs.some((d) => d.category === "spec" && d.path === "docs/specs/pm-spec.md"));
  assert.ok(docs.some((d) => d.category === "adr" && d.path === "docs/adr/0029-pm.md"));
  assert.ok(docs.some((d) => d.category === "issue"));

  const docContent = readProjectPmDoc(repo, "docs/specs/pm-spec.md");
  assert.equal(docContent?.content, "# PM Spec\n");
});

test("MarkdownTrackerAdapter enforces fsFence against traversal/symlinks and degrades malformed frontmatter", async () => {
  const repo = path.join(tempRoot, "repo-sec");
  const outside = path.join(tempRoot, "outside-sec");
  fs.mkdirSync(path.join(repo, ".sovrel", "issues"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.md"), "# Secret\n", "utf8");

  assert.throws(
    () => new MarkdownTrackerAdapter(repo, { mdRoot: "../../outside" }),
    (err: unknown) => err instanceof McpSkillsError && err.status === 403,
  );
  assert.throws(
    () => readProjectPmDoc(repo, "../outside-sec/secret.md"),
    (err: unknown) => err instanceof McpSkillsError && err.status === 403,
  );

  // Malformed unclosed frontmatter must not crash parsing.
  const malformedPath = path.join(repo, ".sovrel", "issues", "005-broken.md");
  fs.writeFileSync(malformedPath, "---\nid: MD-005\ntitle: \"Broken\n\n# Fallback Heading\n- [ ] Check me\n", "utf8");
  const parsed = parseIssueMarkdown(fs.readFileSync(malformedPath, "utf8"), "MD-005", "fallback");
  assert.equal(parsed.malformed, true);
  assert.equal(parsed.dod.length, 1);
  assert.match(toggleDodCheckboxInBody("- [ ] Check me\n", 0, true), /-\s\[x\] Check me/);

  const adapter = new MarkdownTrackerAdapter(repo);
  const items = await adapter.listItems();
  assert.equal(items.length, 1);
  assert.equal(items[0]?.id, "MD-005");

  // Junction / directory symlink escaping repo root must be rejected cleanly.
  const escapeRepo = path.join(tempRoot, "repo-symlink");
  fs.mkdirSync(path.join(escapeRepo, ".sovrel"), { recursive: true });
  let createdJunction = false;
  try {
    fs.symlinkSync(
      outside,
      path.join(escapeRepo, ".sovrel", "issues"),
      process.platform === "win32" ? "junction" : "dir",
    );
    createdJunction = true;
  } catch {
    createdJunction = false;
  }
  if (createdJunction) {
    const escapedAdapter = new MarkdownTrackerAdapter(escapeRepo);
    await assert.rejects(
      () => escapedAdapter.listItems(),
      (err: unknown) => err instanceof McpSkillsError && err.status === 403,
    );
  }
});
