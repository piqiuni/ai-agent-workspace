import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  commitGitChanges,
  createSessionWorktree,
  GitInspectorError,
  inspectGitDiff,
  inspectGitStatus,
  MAX_FILE_DIFF_BYTES,
  pushGitChanges,
  suggestCommitMessage,
} from "../src/git/inspector.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

function createTempGitRepo(): { root: string; repo: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aiaw-git-inspector-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# Demo\nInitial line\n", "utf8");
  git(repo, ["add", "README.md"]);
  git(repo, ["commit", "-m", "chore: initial commit"]);
  return {
    root,
    repo,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("inspectGitStatus and inspectGitDiff report non-git directory cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiaw-non-git-"));
  try {
    const status = await inspectGitStatus(dir);
    assert.equal(status.isGitRepo, false);
    assert.equal(status.branch, null);
    assert.equal(status.totalChanged, 0);

    const diff = await inspectGitDiff(dir, "unstaged");
    assert.equal(diff.isGitRepo, false);
    assert.deepEqual(diff.files, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("status, unstaged/staged/branch diff, suggestCommitMessage, and commit work end to end", async () => {
  const fixture = createTempGitRepo();
  try {
    const clean = await inspectGitStatus(fixture.repo);
    assert.equal(clean.isGitRepo, true);
    assert.equal(clean.branch, "main");
    assert.equal(clean.totalChanged, 0);

    // Modify tracked file and create an untracked file
    fs.writeFileSync(path.join(fixture.repo, "README.md"), "# Demo\nUpdated line\n", "utf8");
    fs.mkdirSync(path.join(fixture.repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(fixture.repo, "src", "feature.ts"), "export const answer = 42;\n", "utf8");

    const dirty = await inspectGitStatus(fixture.repo);
    assert.equal(dirty.isGitRepo, true);
    assert.equal(dirty.unstaged.length, 1);
    assert.equal(dirty.untracked.length, 1);
    assert.equal(dirty.totalChanged, 2);

    const unstagedDiff = await inspectGitDiff(fixture.repo, "unstaged");
    assert.equal(unstagedDiff.scope, "unstaged");
    assert.equal(unstagedDiff.files.length, 2);
    const readmeDiff = unstagedDiff.files.find((item) => item.path === "README.md");
    assert.ok(readmeDiff);
    assert.equal(readmeDiff.additions, 1);
    assert.equal(readmeDiff.deletions, 1);
    assert.match(readmeDiff.diff, /\+Updated line/);

    const singleFileDiff = await inspectGitDiff(fixture.repo, "unstaged", "README.md");
    assert.equal(singleFileDiff.files.length, 1);
    assert.equal(singleFileDiff.files[0]?.path, "README.md");

    // Stage README.md only
    git(fixture.repo, ["add", "README.md"]);
    const stagedDiff = await inspectGitDiff(fixture.repo, "staged");
    assert.equal(stagedDiff.files.length, 1);
    assert.equal(stagedDiff.files[0]?.path, "README.md");

    const suggestion = await suggestCommitMessage(fixture.repo);
    assert.equal(suggestion.basedOn, "staged");
    assert.equal(suggestion.type, "docs");
    assert.ok(suggestion.message.startsWith("docs:"));
    assert.ok(suggestion.message.length <= 72);

    // Empty commit message rejected with 400
    await assert.rejects(
      () => commitGitChanges(fixture.repo, { message: "   " }),
      (error: unknown) =>
        error instanceof GitInspectorError &&
        error.status === 400 &&
        error.code === "invalid_commit_message",
    );

    // Commit everything on a feature branch to also exercise branch diff
    git(fixture.repo, ["checkout", "-b", "feat/demo"]);
    const committed = await commitGitChanges(fixture.repo, {
      message: "feat: add feature module and update docs",
      stageAll: true,
    });
    assert.equal(committed.ok, true);
    assert.match(committed.sha, /^[0-9a-f]{40}$/i);
    assert.equal(committed.branch, "feat/demo");
    assert.equal(committed.summary, "feat: add feature module and update docs");

    const afterCommit = await inspectGitStatus(fixture.repo);
    assert.equal(afterCommit.totalChanged, 0);

    const branchDiff = await inspectGitDiff(fixture.repo, "branch");
    assert.equal(branchDiff.baseRef, "main");
    assert.equal(branchDiff.files.length, 2);
    assert.ok(branchDiff.files.some((item) => item.path === "src/feature.ts"));
  } finally {
    fixture.cleanup();
  }
});

test("inspectGitDiff truncates oversized diffs safely and rejects unsafe file paths", async () => {
  const fixture = createTempGitRepo();
  try {
    await assert.rejects(
      () => inspectGitDiff(fixture.repo, "unstaged", "../outside.txt"),
      (error: unknown) =>
        error instanceof GitInspectorError &&
        error.status === 400 &&
        error.code === "invalid_file_path",
    );
    await assert.rejects(
      () => inspectGitDiff(fixture.repo, "unstaged", "--exec=evil"),
      (error: unknown) =>
        error instanceof GitInspectorError &&
        error.status === 400 &&
        error.code === "invalid_file_path",
    );

    const bigLine = "x".repeat(1024);
    const bigContent = Array.from({ length: 80 }, () => bigLine).join("\n");
    fs.writeFileSync(path.join(fixture.repo, "README.md"), bigContent, "utf8");

    const diff = await inspectGitDiff(fixture.repo, "unstaged", "README.md");
    assert.equal(diff.files.length, 1);
    assert.equal(diff.files[0]?.truncated, true);
    assert.equal(diff.truncated, true);
    assert.ok(
      Buffer.byteLength(diff.files[0]!.diff, "utf8") <= MAX_FILE_DIFF_BYTES,
      "single file diff must respect 64KB cap",
    );
  } finally {
    fixture.cleanup();
  }
});

test("createSessionWorktree creates isolated worktree and pushGitChanges pushes to bare remote", async () => {
  const fixture = createTempGitRepo();
  const worktreeRoot = path.join(fixture.root, "worktrees");
  const bareRemote = path.join(fixture.root, "remote.git");
  try {
    // Reject invalid branch names
    await assert.rejects(
      () =>
        createSessionWorktree(fixture.repo, {
          branchName: "../evil",
          worktreeRootDir: worktreeRoot,
        }),
      (error: unknown) =>
        error instanceof GitInspectorError &&
        error.status === 400 &&
        error.code === "invalid_branch_name",
    );

    const created = await createSessionWorktree(fixture.repo, {
      branchName: "feat/isolated-wt",
      worktreeRootDir: worktreeRoot,
    });
    assert.equal(created.branch, "feat/isolated-wt");
    assert.equal(created.baseBranch, "main");
    assert.ok(fs.existsSync(path.join(created.worktreePath, "README.md")));
    assert.notEqual(path.resolve(created.worktreePath), path.resolve(fixture.repo));

    // Duplicate branch fails cleanly with 409
    await assert.rejects(
      () =>
        createSessionWorktree(fixture.repo, {
          branchName: "feat/isolated-wt",
          worktreeRootDir: worktreeRoot,
        }),
      (error: unknown) =>
        error instanceof GitInspectorError &&
        error.status === 409 &&
        error.code === "branch_exists",
    );

    // Push test against a local bare remote
    fs.mkdirSync(bareRemote, { recursive: true });
    git(bareRemote, ["init", "--bare"]);
    git(fixture.repo, ["remote", "add", "origin", bareRemote]);

    const pushResult = await pushGitChanges(fixture.repo);
    assert.equal(pushResult.ok, true);
    assert.equal(pushResult.branch, "main");
    assert.equal(pushResult.remote, "origin");

    const statusAfterPush = await inspectGitStatus(fixture.repo);
    assert.equal(statusAfterPush.upstream, "origin/main");
    assert.equal(statusAfterPush.ahead, 0);
  } finally {
    fixture.cleanup();
  }
});
