import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CheckpointError,
  captureTurnCheckpoint,
  diffFromCheckpoint,
  listTurnCheckpoints,
  restoreTurnCheckpoint,
} from "../src/git/checkpoints.js";
import type { HostRow } from "../src/db.js";
import { runCodexSessionAction } from "../src/routes/checkpoints.js";
import { TurnLeaseBusyError, TurnLeaseCoordinator, turnLeaseKey } from "../src/sessions/turnLease.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-ckpt-test-"));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.log\n", "utf8");
  fs.writeFileSync(path.join(dir, "app.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, "notes.txt"), "initial notes\n", "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial commit"]);
  return dir;
}

function localHostStub(): HostRow {
  return {
    id: "host-local-ckpt",
    userId: "user-1",
    createdAt: 1,
    updatedAt: 1,
    config: {
      name: "Local",
      kind: "local",
      enabled: true,
    },
  } as HostRow;
}

test("captureTurnCheckpoint skips non-git directories gracefully without failing", async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-non-git-"));
  try {
    const res = await captureTurnCheckpoint({
      cwd: nonGitDir,
      sessionId: "session-non-git",
      turnKey: "turn-1",
      label: "First turn",
    });
    assert.equal(res.captured, false);
    assert.equal(res.skipped, true);
    assert.equal(res.reason, "not_git_repo");
    assert.equal(res.checkpoint, null);

    const listing = await listTurnCheckpoints(nonGitDir, "session-non-git");
    assert.equal(listing.isGitRepo, false);
    assert.deepEqual(listing.checkpoints, []);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("captureTurnCheckpoint never pollutes git log, git status, or user staged index, and skips unchanged turns", async () => {
  const repo = makeTempRepo();
  try {
    // Stage a deliberate change in user's real `.git/index` and leave another unstaged + untracked.
    fs.writeFileSync(path.join(repo, "app.ts"), "export const version = 2;\n", "utf8");
    git(repo, ["add", "app.ts"]);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const version = 3;\n", "utf8");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "brand new file\n", "utf8");
    fs.writeFileSync(path.join(repo, "ignored.log"), "secret ignored log\n", "utf8");

    const logBefore = git(repo, ["log", "--oneline"]);
    const statusBefore = git(repo, ["status", "--porcelain"]);
    const cachedBefore = git(repo, ["diff", "--cached"]);
    const branchesBefore = git(repo, ["branch", "-a"]);

    const first = await captureTurnCheckpoint({
      cwd: repo,
      sessionId: "codex:session/alpha",
      turnKey: "turn-1",
      label: "Before turn 1",
    });
    assert.equal(first.captured, true);
    assert.equal(first.skipped, false);
    assert.ok(first.checkpoint);
    assert.match(first.checkpoint.ref, /^refs\/sovrel\/checkpoints\//);

    // Zero pollution assertions
    assert.equal(git(repo, ["log", "--oneline"]), logBefore);
    assert.equal(git(repo, ["status", "--porcelain"]), statusBefore);
    assert.equal(git(repo, ["diff", "--cached"]), cachedBefore);
    assert.equal(git(repo, ["branch", "-a"]), branchesBefore);

    // Calling again with no working-tree changes silently skips
    const second = await captureTurnCheckpoint({
      cwd: repo,
      sessionId: "codex:session/alpha",
      turnKey: "turn-2",
      label: "Unchanged turn",
    });
    assert.equal(second.captured, false);
    assert.equal(second.skipped, true);
    assert.equal(second.reason, "no_changes");

    const listed = await listTurnCheckpoints(repo, "codex:session/alpha");
    assert.equal(listed.isGitRepo, true);
    assert.equal(listed.checkpoints.length, 1);
    assert.equal(listed.checkpoints[0]?.turnKey, "turn-1");
    assert.equal(listed.checkpoints[0]?.label, "Before turn 1");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("diffFromCheckpoint accurately computes tracked, untracked, deleted diffs and honors maxDiffBytes cap", async () => {
  const repo = makeTempRepo();
  const sessionId = "session-diff-check";
  try {
    const t1 = await captureTurnCheckpoint({
      cwd: repo,
      sessionId,
      turnKey: "turn-1",
      label: "Baseline",
    });
    assert.equal(t1.captured, true);

    // Simulate turn 1 edits: modify app.ts, delete notes.txt, add nested untracked file
    fs.writeFileSync(
      path.join(repo, "app.ts"),
      "export const version = 42;\nexport const feature = true;\n",
      "utf8",
    );
    fs.rmSync(path.join(repo, "notes.txt"));
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "added.ts"), "export const added = 'yes';\n", "utf8");

    const t2 = await captureTurnCheckpoint({
      cwd: repo,
      sessionId,
      turnKey: "turn-2",
      label: "After edits",
    });
    assert.equal(t2.captured, true);
    assert.equal(t2.checkpoint?.filesChanged, 3);

    const diffVsWorking = await diffFromCheckpoint(repo, sessionId, "turn-1");
    const paths = diffVsWorking.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ["app.ts", "notes.txt", "src/added.ts"]);
    assert.equal(diffVsWorking.stats.filesChanged, 3);
    assert.match(diffVsWorking.diff, /\+export const version = 42;/);
    assert.match(diffVsWorking.diff, /\+export const added = 'yes';/);
    assert.match(diffVsWorking.diff, /-initial notes/);
    assert.equal(diffVsWorking.truncated, false);

    // Comparing turn-1 to turn-2 directly
    const diffBetweenTurns = await diffFromCheckpoint(repo, sessionId, "turn-1", {
      compareTurnKey: "turn-2",
    });
    assert.equal(diffBetweenTurns.compareTo, "turn-2");
    assert.equal(diffBetweenTurns.stats.filesChanged, 3);

    // Truncation guard on large diff
    fs.writeFileSync(path.join(repo, "src", "large.txt"), "x".repeat(4000) + "\n", "utf8");
    const capped = await diffFromCheckpoint(repo, sessionId, "turn-1", { maxDiffBytes: 1024 });
    assert.equal(capped.truncated, true);
    assert.ok(capped.totalBytes > 1024);
    assert.ok(Buffer.byteLength(capped.diff, "utf8") <= 1024);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("restoreTurnCheckpoint requires confirm:true, captures pre-restore backup, and restores working tree without touching index", async () => {
  const repo = makeTempRepo();
  const sessionId = "session-restore-check";
  try {
    // Stage a specific file in real index to ensure restore never touches `.git/index`
    fs.writeFileSync(path.join(repo, "notes.txt"), "staged note\n", "utf8");
    git(repo, ["add", "notes.txt"]);
    const cachedBefore = git(repo, ["diff", "--cached"]);
    const logBefore = git(repo, ["log", "--oneline"]);

    // Ignored file must survive rollback untouched
    fs.writeFileSync(path.join(repo, "ignored.log"), "keep ignored\n", "utf8");

    const t1 = await captureTurnCheckpoint({
      cwd: repo,
      sessionId,
      turnKey: "turn-1",
      label: "Safe state",
    });
    assert.equal(t1.captured, true);

    // Apply destructive edits in working tree
    fs.writeFileSync(path.join(repo, "app.ts"), "export const version = 999;\n", "utf8");
    fs.rmSync(path.join(repo, "notes.txt"));
    fs.mkdirSync(path.join(repo, "extra", "nested"), { recursive: true });
    fs.writeFileSync(path.join(repo, "extra", "nested", "temp.txt"), "should disappear\n", "utf8");

    // Must fail without confirm: true
    await assert.rejects(
      () => restoreTurnCheckpoint(repo, sessionId, "turn-1", { confirm: false }),
      (error: unknown) => error instanceof CheckpointError && error.status === 400,
    );
    // File must remain untouched after rejected restore
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const version = 999;\n");

    // Confirmed restore
    const restored = await restoreTurnCheckpoint(repo, sessionId, "turn-1", { confirm: true });
    assert.equal(restored.ok, true);
    assert.equal(restored.restoredTurnKey, "turn-1");
    assert.match(restored.backupTurnKey, /^pre-restore-/);
    assert.match(restored.backupRef, /^refs\/sovrel\/checkpoints\/.*\/pre-restore-/);
    assert.equal(restored.restoredFilesCount, 3);

    // Working tree restored accurately
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const version = 1;\n");
    assert.equal(fs.readFileSync(path.join(repo, "notes.txt"), "utf8"), "staged note\n");
    assert.equal(fs.existsSync(path.join(repo, "extra", "nested", "temp.txt")), false);
    assert.equal(fs.existsSync(path.join(repo, "extra")), false);
    // Ignored file preserved
    assert.equal(fs.readFileSync(path.join(repo, "ignored.log"), "utf8"), "keep ignored\n");
    // Real staging index & git log still unpolluted
    assert.equal(git(repo, ["diff", "--cached"]), cachedBefore);
    assert.equal(git(repo, ["log", "--oneline"]), logBefore);

    // The pre-restore backup is listed and can itself be restored to recover the rolled-back edits
    const listing = await listTurnCheckpoints(repo, sessionId);
    const backupEntry = listing.checkpoints.find((c) => c.turnKey === restored.backupTurnKey);
    assert.ok(backupEntry);
    assert.equal(backupEntry.kind, "pre-restore");

    const undoRollback = await restoreTurnCheckpoint(repo, sessionId, restored.backupTurnKey, {
      confirm: true,
    });
    assert.equal(undoRollback.ok, true);
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const version = 999;\n");
    assert.equal(fs.existsSync(path.join(repo, "extra", "nested", "temp.txt")), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("runCodexSessionAction executes thread/compact/start and thread/revert ephemerally and releases leases cleanly", async () => {
  const methodsSeen: Array<{ method: string; params: unknown }> = [];
  const leaseCoordinator = new TurnLeaseCoordinator();
  const host = localHostStub();

  const mockScript = `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n");
        return;
      }
      process.stdout.write(JSON.stringify({
        id: msg.id,
        result: { echoedMethod: msg.method, echoedParams: msg.params }
      }) + "\\n");
    });
    rl.on("close", () => process.exit(0));
  `;

  const spawnFn = (
    _command: string,
    _args: readonly string[],
    options: {
      cwd?: string;
      env: Record<string, string | undefined>;
      stdio: ["pipe", "pipe", "pipe"];
      windowsHide: boolean;
    },
  ) =>
    spawn(process.execPath, ["-e", mockScript], {
      cwd: options.cwd,
      env: options.env,
      stdio: options.stdio,
      windowsHide: true,
    });

  const compactRes = await runCodexSessionAction({
    userId: "user-1",
    host,
    threadId: "thread-codex-1",
    action: "compact",
    runtime: {
      codexBinOverride: process.execPath,
      spawnFn,
      leaseCoordinator,
      inspectExternalBusy: () => ({ externalBusy: false, lockPath: null, reason: "no_lock_file" }),
    },
  });
  assert.equal(compactRes.ok, true);
  assert.equal(compactRes.method, "thread/compact/start");
  assert.deepEqual(compactRes.result, {
    echoedMethod: "thread/compact/start",
    echoedParams: { threadId: "thread-codex-1" },
  });
  // Lease MUST be released after action completes (no zombie lock)
  assert.equal(leaseCoordinator.isHubLeased(turnLeaseKey(host.id, "thread-codex-1")), false);

  const revertRes = await runCodexSessionAction({
    userId: "user-1",
    host,
    threadId: "thread-codex-1",
    action: "revert",
    turnId: "turn-99",
    runtime: {
      codexBinOverride: process.execPath,
      spawnFn,
      leaseCoordinator,
      inspectExternalBusy: () => ({ externalBusy: false, lockPath: null, reason: "no_lock_file" }),
    },
  });
  assert.equal(revertRes.ok, true);
  assert.equal(revertRes.method, "thread/revert");
  assert.deepEqual(revertRes.result, {
    echoedMethod: "thread/revert",
    echoedParams: { threadId: "thread-codex-1", turnId: "turn-99" },
  });
  assert.equal(leaseCoordinator.isHubLeased(turnLeaseKey(host.id, "thread-codex-1")), false);

  // Rejects non-Codex sessions
  await assert.rejects(
    () =>
      runCodexSessionAction({
        userId: "user-1",
        host,
        threadId: "claude:abc-123",
        action: "compact",
      }),
    (error: unknown) => error instanceof CheckpointError && error.status === 409,
  );

  // Rejects when external Codex writer holds lock
  await assert.rejects(
    () =>
      runCodexSessionAction({
        userId: "user-1",
        host,
        threadId: "thread-busy",
        action: "revert",
        runtime: {
          codexBinOverride: process.execPath,
          spawnFn,
          leaseCoordinator,
          inspectExternalBusy: () => ({ externalBusy: true, lockPath: "busy.lock", reason: "os_lock_busy" }),
        },
      }),
    (error: unknown) => error instanceof TurnLeaseBusyError && error.status === 409,
  );
  assert.equal(methodsSeen.length, 0);
});
