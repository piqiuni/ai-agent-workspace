import assert from "node:assert/strict";
import test from "node:test";
import { McpSkillsError } from "../src/mcpSkills/fsFence.js";
import {
  parseGhAuthStatus,
  parseGhVersion,
  probeGitHubCapabilities,
  redactGitHubOutput,
  supportsNativeSubIssues,
  type GhCommandRunner,
} from "../src/pm/githubCapabilities.js";
import {
  assertAllowedGhArgs,
  GitHubGhAdapter,
  validateGitHubRepo,
} from "../src/pm/githubGhAdapter.js";
import type { WorkItemPatch } from "../src/pm/types.js";

test("conditional GitHub edits reject before reading or writing through the CLI", async () => {
  const commands: string[][] = [];
  const adapter = new GitHubGhAdapter({
    githubRepo: "o/r",
    runner: async (args) => {
      commands.push([...args]);
      return { stdout: "", stderr: "", exitCode: 0 };
    },
  });
  const patches: WorkItemPatch[] = [
    { title: "new title", expectedUpdatedAt: 1 },
    { body: "new body", expectedDigest: "sha256:stale" },
    { dodIndex: 0, dodChecked: true, expectedUpdatedAt: 0 },
    { status: "done", expectedDigest: "" },
    { status: "ready", expectedUpdatedAt: 1, expectedDigest: "sha256:base" },
    { phase: "M6", expectedDigest: "sha256:base" },
  ];
  for (const patch of patches) {
    await assert.rejects(adapter.updateItem("#1", patch), (error: unknown) =>
      error instanceof McpSkillsError &&
      error.status === 409 &&
      error.code === "conditional_edit_unsupported");
  }
  assert.deepEqual(commands, []);
});

test("conditional GitHub evidence append fails before any external command", async () => {
  let commands = 0;
  const adapter = new GitHubGhAdapter({ githubRepo: "o/r", runner: async () => {
    commands++;
    return { stdout: "", stderr: "", exitCode: 0 };
  } });
  await assert.rejects(adapter.appendComment("#1", "evidence", { expectedUpdatedAt: 1 }),
    (error: unknown) => error instanceof McpSkillsError && error.status === 409);
  assert.equal(commands, 0);
});

test("probeGitHubCapabilities detects version, sub-issues >= 2.94, missing scopes, and redacts tokens", async () => {
  assert.equal(parseGhVersion("gh version 2.94.0 (2026-10-01)"), "2.94.0");
  assert.equal(supportsNativeSubIssues("2.94.0"), true);
  assert.equal(supportsNativeSubIssues("2.93.9"), false);
  assert.equal(
    redactGitHubOutput("error Bearer abcdefgh123456 ghp_secret123456789"),
    "error [REDACTED_TOKEN] [REDACTED_TOKEN]",
  );

  const authParsed = parseGhAuthStatus(
    "Logged in to github.com account alice (oauth)\n  Token scopes: 'gist', 'repo'",
  );
  assert.equal(authParsed.authenticated, true);
  assert.equal(authParsed.login, "alice");
  assert.deepEqual(authParsed.scopes, ["gist", "repo"]);

  const runnerMissingScope: GhCommandRunner = async (args) => {
    if (args[0] === "--version") {
      return { stdout: "gh version 2.95.0\n", stderr: "", exitCode: 0 };
    }
    return {
      stdout: "Logged in to github.com account alice\n  Token scopes: 'repo'",
      stderr: "",
      exitCode: 0,
    };
  };

  const report = await probeGitHubCapabilities(runnerMissingScope);
  assert.equal(report.available, true);
  assert.equal(report.supportsSubIssues, true);
  assert.equal(report.authenticated, true);
  assert.deepEqual(report.missingScopes, ["project"]);
  assert.match(report.remediationCommand ?? "", /gh auth refresh.*project/);

  const missingCliReport = await probeGitHubCapabilities(async () => ({
    stdout: "",
    stderr: "gh: not found ghp_1234567890",
    exitCode: 127,
  }));
  assert.equal(missingCliReport.available, false);
  assert.equal(missingCliReport.remediationCommand, "gh auth login");
  assert.doesNotMatch(missingCliReport.warning ?? "", /ghp_1234567890/);
});

test("gh arg allowlist and repo validator reject injection and disallowed commands", () => {
  assert.equal(validateGitHubRepo("piqiuni/ai-agent-workspace"), "piqiuni/ai-agent-workspace");
  assert.throws(() => validateGitHubRepo("bad repo; rm -rf /"), McpSkillsError);
  assert.throws(() => validateGitHubRepo("a/../b"), McpSkillsError);

  assert.doesNotThrow(() => assertAllowedGhArgs(["issue", "list", "--repo", "o/r"]));
  assert.throws(() => assertAllowedGhArgs(["repo", "delete", "o/r"]), McpSkillsError);
  assert.throws(() => assertAllowedGhArgs(["issue", "list", "--hostname", "evil.test"]), McpSkillsError);
  assert.throws(() => assertAllowedGhArgs(["issue", "list", "line1\nline2"]), McpSkillsError);
});

test("GitHubGhAdapter enforces caching, sub-issue parent gating, DoD edit, phases, and token redaction", async () => {
  let issueListCalls = 0;
  let lastCreateArgs: readonly string[] = [];
  let lastEditArgs: readonly string[] = [];
  let closedCalled = false;
  let clock = 1000;

  const issuesDb = [
    {
      number: 42,
      title: "Build PM UI",
      body: "## Owner Files\n- `web/src/views/plan/**`\n\n## DoD\n- [ ] Render board\n- [ ] Pass checks\n",
      state: "OPEN",
      url: "https://github.com/piqiuni/ai-agent-workspace/issues/42",
      updatedAt: "2026-12-08T10:00:00Z",
      labels: [{ name: "p1" }, { name: "status:ready" }],
      milestone: { title: "M5", number: 6 },
    },
  ];

  const runner: GhCommandRunner = async (args) => {
    if (args[0] === "--version") return { stdout: "gh version 2.94.2", stderr: "", exitCode: 0 };
    if (args[0] === "auth") {
      return {
        stdout: "Logged in to github.com account alice\n  Token scopes: 'repo', 'project'",
        stderr: "",
        exitCode: 0,
      };
    }
    if (args[0] === "issue" && args[1] === "list") {
      issueListCalls++;
      return { stdout: JSON.stringify(issuesDb), stderr: "", exitCode: 0 };
    }
    if (args[0] === "issue" && args[1] === "view") {
      const num = Number(args[2]);
      const found = issuesDb.find((item) => item.number === num);
      if (!found) return { stdout: "", stderr: "issue not found", exitCode: 1 };
      return { stdout: JSON.stringify(found), stderr: "", exitCode: 0 };
    }
    if (args[0] === "issue" && args[1] === "create") {
      lastCreateArgs = args;
      const created = {
        number: 99,
        title: args[args.indexOf("--title") + 1]!,
        body: args[args.indexOf("--body") + 1]!,
        state: "OPEN",
        url: "https://github.com/piqiuni/ai-agent-workspace/issues/99",
        updatedAt: "2026-12-08T11:00:00Z",
        labels: [{ name: "p0" }],
        milestone: { title: "M5", number: 6 },
      };
      issuesDb.push(created);
      return { stdout: `${created.url}\n`, stderr: "", exitCode: 0 };
    }
    if (args[0] === "issue" && args[1] === "edit") {
      lastEditArgs = args;
      const num = Number(args[2]);
      const found = issuesDb.find((item) => item.number === num)!;
      const bodyIdx = args.indexOf("--body");
      if (bodyIdx >= 0) found.body = args[bodyIdx + 1]!;
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (args[0] === "issue" && args[1] === "close") {
      closedCalled = true;
      const num = Number(args[2]);
      const found = issuesDb.find((item) => item.number === num)!;
      found.state = "CLOSED";
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (args[0] === "issue" && args[1] === "comment") {
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    if (args[0] === "project" && args[1] === "item-add") {
      return { stdout: "{}", stderr: "", exitCode: 0 };
    }
    if (args[0] === "api") {
      return { stdout: JSON.stringify([{ number: 6, title: "M5" }]), stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "unexpected command", exitCode: 1 };
  };

  const adapter = new GitHubGhAdapter({
    githubRepo: "piqiuni/ai-agent-workspace",
    githubProjectNumber: 1,
    runner,
    ttlMs: 10_000,
    now: () => clock,
  });

  const firstList = await adapter.listItems();
  assert.equal(firstList.length, 1);
  assert.equal(firstList[0]?.ref, "#42");
  assert.deepEqual(firstList[0]?.ownerFiles, ["web/src/views/plan/**"]);
  assert.equal(firstList[0]?.dod.length, 2);

  // Within TTL -> cached without re-invoking `gh issue list`.
  clock += 500;
  await adapter.listItems();
  assert.equal(issueListCalls, 1);

  // Past TTL -> re-fetches.
  clock += 11_000;
  await adapter.listItems();
  assert.equal(issueListCalls, 2);

  const created = await adapter.createItem({
    title: "Child work item",
    phase: "M5",
    priority: "p0",
    parentRef: "#42",
  });
  assert.equal(created.ref, "#99");
  assert.ok(lastCreateArgs.includes("--parent"));
  assert.equal(lastCreateArgs[lastCreateArgs.indexOf("--parent") + 1], "42");

  const updated = await adapter.updateItem("#42", {
    status: "done",
    dodIndex: 0,
    dodChecked: true,
  });
  assert.equal(closedCalled, true);
  assert.equal(updated.status, "done");
  assert.equal(updated.dod[0]?.checked, true);
  assert.ok(lastEditArgs.includes("--body"));

  const phases = await adapter.listPhases();
  assert.equal(phases.length, 1);
  assert.equal(phases[0]?.milestoneNumber, 6);
  assert.equal(phases[0]?.done, 1);

  // Secret leakage from stderr must be sanitized.
  const secretAdapter = new GitHubGhAdapter({
    githubRepo: "piqiuni/ai-agent-workspace",
    runner: async () => ({
      stdout: "",
      stderr: "fatal: Bearer supersecrettoken123 failed",
      exitCode: 1,
    }),
  });
  await assert.rejects(
    () => secretAdapter.listItems(),
    (err: unknown) =>
      err instanceof McpSkillsError &&
      !err.message.includes("supersecrettoken123") &&
      err.message.includes("[REDACTED_TOKEN]"),
  );
});
