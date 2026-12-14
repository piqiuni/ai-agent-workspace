import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { McpSkillsError } from "../src/mcpSkills/fsFence.js";
import type { GhCommandRunner } from "../src/pm/githubCapabilities.js";
import { MarkdownTrackerAdapter } from "../src/pm/markdownAdapter.js";
import {
  exportGitHubProgressSnapshot,
  promoteMarkdownPhaseToGitHub,
} from "../src/pm/promote.js";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-pm-promote-"));
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "docs", "roadmap.md"),
    [
      "# Roadmap",
      "",
      "## M5.4 · Core Promote",
      "",
      "## M5.5 · Follow-up",
      "",
    ].join("\n"),
    "utf8",
  );
  return dir;
}

function createMockGhRunner(options: { failOnTitleContains?: string } = {}) {
  const calls: string[][] = [];
  const issues = new Map<
    number,
    { number: number; title: string; body: string; milestone: string | null }
  >();
  let nextNumber = 101;
  let milestoneCreated = true;

  const runner: GhCommandRunner = async (args) => {
    calls.push([...args]);
    if (args[0] === "--version") {
      return { exitCode: 0, stdout: "gh version 2.95.0 (2026-01-01)", stderr: "" };
    }
    if (args[0] === "api" && args[1]?.includes("/milestones") && !args.includes("-X")) {
      const list = milestoneCreated ? [{ number: 1, title: "M5.4" }] : [];
      return { exitCode: 0, stdout: JSON.stringify(list), stderr: "" };
    }
    if (args[0] === "api" && args[1]?.includes("/milestones") && args.includes("POST")) {
      milestoneCreated = true;
      return { exitCode: 0, stdout: JSON.stringify({ number: 1, title: "M5.4" }), stderr: "" };
    }
    if (args[0] === "issue" && args[1] === "create") {
      const titleIdx = args.indexOf("--title");
      const title = titleIdx >= 0 ? (args[titleIdx + 1] ?? "") : "";
      const bodyIdx = args.indexOf("--body");
      const body = bodyIdx >= 0 ? (args[bodyIdx + 1] ?? "") : "";
      const msIdx = args.indexOf("--milestone");
      const milestone = msIdx >= 0 ? (args[msIdx + 1] ?? null) : null;

      if (options.failOnTitleContains && title.includes(options.failOnTitleContains)) {
        return { exitCode: 1, stdout: "", stderr: "transient GitHub 502 with ghp_secretTokenValue123456" };
      }

      const num = nextNumber++;
      issues.set(num, { number: num, title, body, milestone });
      return {
        exitCode: 0,
        stdout: `https://github.com/acme/demo/issues/${num}\n`,
        stderr: "",
      };
    }
    if (args[0] === "issue" && args[1] === "view") {
      const num = Number.parseInt(args[2] ?? "0", 10);
      const found = issues.get(num);
      if (!found) {
        return { exitCode: 1, stdout: "", stderr: "Could not resolve to an Issue" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          number: found.number,
          title: found.title,
          body: found.body,
          state: "OPEN",
          url: `https://github.com/acme/demo/issues/${found.number}`,
          updatedAt: "2026-12-08T12:00:00Z",
          labels: [],
          milestone: found.milestone ? { title: found.milestone, number: 1 } : null,
        }),
        stderr: "",
      };
    }
    if (args[0] === "issue" && args[1] === "list") {
      const list = [...issues.values()].map((entry) => ({
        number: entry.number,
        title: entry.title,
        body: entry.body,
        state: "OPEN",
        url: `https://github.com/acme/demo/issues/${entry.number}`,
        updatedAt: "2026-12-08T12:00:00Z",
        labels: [],
        milestone: entry.milestone ? { title: entry.milestone, number: 1 } : null,
      }));
      return { exitCode: 0, stdout: JSON.stringify(list), stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  return { runner, calls };
}

test("promoteMarkdownPhaseToGitHub dry-run previews without invoking gh issue create or writing files", async (t) => {
  const repoRoot = makeTempRepo();
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const md = new MarkdownTrackerAdapter(repoRoot);
  await md.createItem({
    title: "Promote first task",
    phase: "M5.4",
    ownerFiles: ["server/src/pm/promote.ts"],
    dod: [{ text: "Test dry run", checked: false }],
  });
  await md.createItem({
    title: "Different phase task",
    phase: "M5.5",
  });

  const { runner, calls } = createMockGhRunner();
  const preview = await promoteMarkdownPhaseToGitHub(
    repoRoot,
    {
      phase: "M5.4",
      githubRepo: "acme/demo",
      dryRun: true,
    },
    { ghRunner: runner },
  );

  assert.equal(preview.dryRun, true);
  assert.equal(preview.items.length, 1);
  assert.equal(preview.items[0]?.action, "would_create");
  assert.equal(calls.length, 0);

  const itemAfter = await md.getItem("MD-001");
  assert.equal(itemAfter?.githubIssue, null);
});

test("promoteMarkdownPhaseToGitHub persists githubIssue atomically and skips mapped items on re-run", async (t) => {
  const repoRoot = makeTempRepo();
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const md = new MarkdownTrackerAdapter(repoRoot);
  await md.createItem({
    title: "Task Alpha",
    phase: "M5.4",
    dod: [{ text: "Alpha passes", checked: false }],
  });
  await md.createItem({
    title: "Task FailOnce",
    phase: "M5.4",
  });
  await md.createItem({
    title: "Task Gamma",
    phase: "M5.4",
    parentRef: "MD-001",
  });

  // First run fails on Task FailOnce -> Task Alpha & Task Gamma succeed and persist mappings.
  const firstGh = createMockGhRunner({ failOnTitleContains: "FailOnce" });
  const firstRun = await promoteMarkdownPhaseToGitHub(
    repoRoot,
    { phase: "M5.4", githubRepo: "acme/demo", dryRun: false },
    { ghRunner: firstGh.runner },
  );

  assert.equal(firstRun.createdCount, 2);
  assert.equal(firstRun.failedCount, 1);
  const failedEntry = firstRun.items.find((i) => i.ref === "MD-002");
  assert.equal(failedEntry?.action, "failed");
  assert.ok(!failedEntry?.error?.includes("ghp_secretTokenValue123456"));

  const alphaItem = await md.getItem("MD-001");
  assert.equal(alphaItem?.githubIssue, "#101");
  const gammaItem = await md.getItem("MD-003");
  assert.equal(gammaItem?.githubIssue, "#102");

  // Unknown remote writes are fenced across later requests, even if connectivity recovers.
  const secondGh = createMockGhRunner();
  const resumeRun = await promoteMarkdownPhaseToGitHub(
    repoRoot,
    { phase: "M5.4", githubRepo: "acme/demo", dryRun: false },
    { ghRunner: secondGh.runner },
  );

  assert.equal(resumeRun.createdCount, 0);
  assert.equal(resumeRun.skippedCount, 2);
  assert.equal(resumeRun.failedCount, 1);
  assert.equal(resumeRun.items.find(item => item.action === "failed")?.outcome, "outcome_unknown");
  const createCalls = secondGh.calls.filter(
    (args) => args[0] === "issue" && args[1] === "create",
  );
  assert.equal(createCalls.length, 0);
  assert.equal((await md.getItem("MD-002"))?.githubIssue, null);

  // Third run is 100% no-op idempotent.
  const thirdGh = createMockGhRunner();
  const noopRun = await promoteMarkdownPhaseToGitHub(
    repoRoot,
    { phase: "M5.4", githubRepo: "acme/demo", dryRun: false },
    { ghRunner: thirdGh.runner },
  );
  assert.equal(noopRun.createdCount, 0);
  assert.equal(noopRun.skippedCount, 2);
  assert.equal(noopRun.failedCount, 1);
  assert.equal(thirdGh.calls.filter(args => args[0] === "issue" && args[1] === "create").length, 0);
});

test("exportGitHubProgressSnapshot writes fenced markdown summary and blocks path traversal", async (t) => {
  const repoRoot = makeTempRepo();
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));

  const md = new MarkdownTrackerAdapter(repoRoot);
  await md.createItem({ title: "Completed Task", phase: "M5.4", status: "done" });
  await md.createItem({ title: "Pending Task", phase: "M5.4", status: "in_progress" });

  const preview = await exportGitHubProgressSnapshot(repoRoot, md, {
    phase: "M5.4",
    writePath: "docs/progress.md",
    dryRun: true,
  });
  assert.equal(preview.written, false);
  assert.equal(preview.totalItems, 2);
  assert.equal(preview.doneItems, 1);
  assert.ok(preview.markdown.includes("1/2 (50%)"));
  assert.ok(!fs.existsSync(path.join(repoRoot, "docs", "progress.md")));

  const written = await exportGitHubProgressSnapshot(repoRoot, md, {
    phase: "M5.4",
    writePath: "docs/progress.md",
    dryRun: false,
  });
  assert.equal(written.written, true);
  assert.equal(written.outputPath, "docs/progress.md");
  assert.ok(fs.existsSync(path.join(repoRoot, "docs", "progress.md")));

  await assert.rejects(
    () =>
      exportGitHubProgressSnapshot(repoRoot, md, {
        writePath: "../outside.md",
        dryRun: false,
      }),
    (err: unknown) => err instanceof McpSkillsError && err.status === 403,
  );
});
