import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";

const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-cleanup-data-"));
const repoDir = await mkdtemp(path.join(tempBase, "aiaw-worker-cleanup-repo-"));
process.env.CODEX_HUB_DATA = dataDir;

const db = await import("../src/db.js");
const workerStore = await import("../src/delegationWorkerStore.js");
const cleanup = await import("../src/delegationWorkerCleanup.js");
const worktrees = await import("../src/delegationWorktree.js");

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(
    result.status,
    0,
    `git ${args.join(" ")} failed: ${String(result.stderr ?? result.error?.message ?? "").trim()}`,
  );
  return String(result.stdout ?? "").trim();
}

function branchExists(repoRoot: string, branch: string): boolean {
  return spawnSync(
    "git",
    ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { windowsHide: true },
  ).status === 0;
}

runGit(repoDir, ["init"]);
runGit(repoDir, ["config", "user.email", "fixture@example.test"]);
runGit(repoDir, ["config", "user.name", "Fixture"]);
fs.writeFileSync(path.join(repoDir, "README.md"), "fixture\n");
runGit(repoDir, ["add", "."]);
runGit(repoDir, ["commit", "-m", "fixture"]);
runGit(repoDir, ["branch", "-M", "main"]);
const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

const userId = "worker-cleanup-user";
const hostId = "worker-cleanup-host";
const workspaceId = "worker-cleanup-workspace";
const delegationId = "worker-cleanup-delegation";

db.createUser({
  id: userId,
  username: userId,
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(userId, "worker-cleanup-agent", "Cleanup Fixture", "fixture-token-hash");
db.insertHost(userId, hostId, {
  name: "Worker cleanup fixture host",
  kind: "local",
  codexBin: process.execPath,
  enabled: true,
});
db.insertWorkspace({
  id: workspaceId,
  userId,
  projectId: null,
  hostId,
  cwd: repoDir,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
db.savePathMapping({
  userId,
  hostId,
  workspaceId,
  localRoot: repoDir,
  hostRoot: repoDir,
  state: "verified",
  platform: process.platform === "win32" ? "win32" : "posix",
  caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
  homePath: path.dirname(repoDir),
  verifiedAt: Date.now(),
  errorCode: null,
  error: null,
});
db.insertDelegation({
  id: delegationId,
  userId,
  sourceAgentId: "worker-cleanup-agent",
  targetProviderId: "codex",
  targetHostId: hostId,
  targetWorkspaceId: workspaceId,
  targetWorkspaceRoot: repoDir,
  taskPrompt: "Cleanup fixture delegation",
  permission: "workspace",
  acceptanceCommands: [],
  acceptanceProfileIds: [],
  dependsOn: [],
  status: "planned",
  timeoutSeconds: 600,
  expiresAt: Date.now() + 10 * 60_000,
  canceledAt: null,
});

function seedRun(input: {
  executionId: string;
  state: string;
  branch: string;
  delegationId?: string;
  hostId?: string;
  workspaceId?: string;
}): void {
  const now = Date.now();
  const result = {
    summary: "fixture",
    changedFiles: ["README.md"],
    artifactRefs: [],
    errorCode: null,
    error: null,
    collectedAt: now,
    worker: {
      adapter: "codex-exec-worker-v1",
      mode: "semi-auto",
      pid: null,
      exitCode: 0,
      signal: null,
      tokensUsed: 0,
      summaryTruncated: false,
      logBytes: { stdout: 0, stderr: 0, result: 0 },
      worktree: input.branch
        ? {
            branch: input.branch,
            baseBranch: "main",
            baseCommit,
            changedFiles: ["README.md"],
            diffStat: "",
          }
        : null,
      startedAt: now,
      endedAt: now,
    },
  };
  db.db.prepare(
    `INSERT INTO delegation_runtime_runs
       (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
        state, revision, cancel_epoch, adapter_version, result_json, created_at, updated_at)
     VALUES (?, ?, ?, 'codex', ?, ?, ?, 1, 0, 'codex-exec-worker-v1', ?, ?, ?)`,
  ).run(
    input.executionId,
    userId,
    input.delegationId ?? delegationId,
    input.hostId ?? hostId,
    input.workspaceId ?? workspaceId,
    input.state,
    JSON.stringify(result),
    now,
    now,
  );
}

after(async () => {
  try {
    db.db.close();
  } catch {
    /* the test process may already have closed the connection */
  }
  for (const target of [dataDir, repoDir]) {
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Codex Worker worktree cleanup", () => {
  test("removes the worktree and branch, then persists cleanup", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    assert.ok(fs.existsSync(created.worktreePath));
    assert.ok(branchExists(repoDir, created.branch));

    const result = await cleanup.cleanupCodexWorkerWorktree(
      userId,
      delegationId,
      executionId,
    );
    assert.equal(result.ok, true);
    assert.equal(result.branch, created.branch);
    assert.equal(result.removed, true);
    assert.equal(fs.existsSync(created.worktreePath), false);
    assert.equal(branchExists(repoDir, created.branch), false);

    const run = workerStore.getCodexWorkerRun(userId, executionId);
    assert.equal(run?.worktreeCleanup?.branch, created.branch);
    assert.equal(run?.worktreeCleanup?.removed, true);
    assert.equal(run?.worktreeCleanup?.cleanedAt, result.cleanedAt);

    await assert.rejects(
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId),
      (error: unknown) =>
        error instanceof cleanup.DelegationWorkerCleanupError &&
        error.status === 409 &&
        error.code === "already_cleaned",
    );
  });

  test("rejects a run that is not terminal", async () => {
    const executionId = randomUUID();
    seedRun({
      executionId,
      state: "running",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
    });
    await assert.rejects(
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId),
      (error: unknown) =>
        error instanceof cleanup.DelegationWorkerCleanupError &&
        error.status === 409 &&
        error.code === "worker_not_terminal",
    );
  });

  test("rejects an execution id that would escape the worktree root", async () => {
    seedRun({
      executionId: "../../escape",
      state: "succeeded",
      branch: "aiaw/worker-deadbeef-deadbeef",
    });
    await assert.rejects(
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, "../../escape"),
      (error: unknown) =>
        error instanceof cleanup.DelegationWorkerCleanupError &&
        error.status === 409 &&
        error.code === "worktree_path_invalid",
    );
  });

  test("reports a missing worktree explicitly without inventing one", async () => {
    const executionId = randomUUID();
    seedRun({
      executionId,
      state: "failed",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
    });
    const result = await cleanup.cleanupCodexWorkerWorktree(
      userId,
      delegationId,
      executionId,
    );
    assert.equal(result.ok, true);
    assert.equal(result.removed, false);
    const run = workerStore.getCodexWorkerRun(userId, executionId);
    assert.equal(run?.worktreeCleanup?.removed, false);
  });

  test("rejects a terminal run with no recorded worktree", async () => {
    const executionId = randomUUID();
    seedRun({ executionId, state: "succeeded", branch: "" });
    await assert.rejects(
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId),
      (error: unknown) =>
        error instanceof cleanup.DelegationWorkerCleanupError &&
        error.status === 409 &&
        error.code === "worktree_not_found",
    );
  });

  test("rejects WS Hosts before touching a remote path", async () => {
    const wsHostId = "worker-cleanup-ws-host";
    db.insertHost(userId, wsHostId, {
      name: "Worker cleanup WS fixture host",
      kind: "ws",
      wsUrl: "ws://127.0.0.1:1",
      enabled: true,
    });
    const wsDelegationId = "worker-cleanup-ws-delegation";
    db.insertDelegation({
      id: wsDelegationId,
      userId,
      sourceAgentId: "worker-cleanup-agent",
      targetProviderId: "codex",
      targetHostId: wsHostId,
      targetWorkspaceId: workspaceId,
      targetWorkspaceRoot: repoDir,
      taskPrompt: "Cleanup WS fixture delegation",
      permission: "workspace",
      acceptanceCommands: [],
      acceptanceProfileIds: [],
      dependsOn: [],
      status: "planned",
      timeoutSeconds: 600,
      expiresAt: Date.now() + 10 * 60_000,
      canceledAt: null,
    });
    const executionId = randomUUID();
    seedRun({
      executionId,
      state: "succeeded",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
      hostId: wsHostId,
      delegationId: wsDelegationId,
    });
    await assert.rejects(
      cleanup.cleanupCodexWorkerWorktree(userId, wsDelegationId, executionId),
      (error: unknown) =>
        error instanceof cleanup.DelegationWorkerCleanupError &&
        error.status === 409 &&
        error.code === "platform_unsupported",
    );
  });
});
