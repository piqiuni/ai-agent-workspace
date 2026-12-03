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
const review = await import("../src/delegationWorkerReview.js");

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

function gitObjectExists(repoRoot: string, objectId: string): boolean {
  return spawnSync(
    "git",
    ["-C", repoRoot, "cat-file", "-e", `${objectId}^{commit}`],
    { windowsHide: true },
  ).status === 0;
}

function codeOf(error: unknown): { status: number; code: string } | null {
  if (!error || typeof error !== "object") return null;
  const status = Number((error as { status?: unknown }).status);
  const code = String((error as { code?: unknown }).code ?? "");
  return Number.isInteger(status) && code ? { status, code } : null;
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

  test("allows exactly one of two concurrent cleanup claims", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });

    const outcomes = await Promise.allSettled([
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId),
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId),
    ]);
    const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const losers = outcomes.filter((outcome) => outcome.status === "rejected");
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(codeOf(losers[0]?.reason)?.status, 409);
    assert.equal(codeOf(losers[0]?.reason)?.code, "already_cleaned");
    assert.equal(fs.existsSync(created.worktreePath), false);
    assert.equal(branchExists(repoDir, created.branch), false);

    const run = workerStore.getCodexWorkerRun(userId, executionId);
    assert.equal(run?.worktreeCleanup?.state, "completed");
    assert.equal(run?.worktreeCleanup?.removed, true);
  });

  test("cleanup, confirmation, dirty source and moved source settle once", async () => {
    const execution = async () => {
      const executionId = randomUUID();
      const created = worktrees.createWorkerWorktree({
        repoRoot: repoDir,
        delegationId,
        executionId,
        baseBranch: "main",
      });
      seedRun({ executionId, state: "succeeded", branch: created.branch });
      fs.writeFileSync(path.join(created.worktreePath, "README.md"), "fixture\nreview edge\n");
      return {
        executionId,
        worktreePath: created.worktreePath,
        snapshot: await review.createWorkerReviewSnapshot(
          userId,
          delegationId,
          executionId,
        ),
      };
    };

    const raced = await execution();
    const racedOutcomes = await Promise.allSettled([
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, raced.executionId),
      review.confirmWorkerReviewSnapshot(userId, delegationId, raced.executionId, {
        reviewId: raced.snapshot.id,
        expectedTreeHash: raced.snapshot.treeHash,
        expectedSourceHead: raced.snapshot.sourceHead,
        expectedWorkerHead: raced.snapshot.workerHead,
      }),
    ]);
    assert.equal(
      racedOutcomes.filter((outcome) => outcome.status === "fulfilled").length,
      1,
    );
    assert.equal(codeOf(racedOutcomes[0]?.reason)?.code, "review_active");
    assert.equal(
      db.getDelegationWorkerReview(userId, raced.snapshot.id)?.state,
      "confirmed",
    );
    assert.equal(workerStore.getCodexWorkerRun(userId, raced.executionId)?.worktreeCleanup, null);

    const dirty = await execution();
    fs.writeFileSync(path.join(repoDir, "source-dirty-edge.txt"), "dirty\n");
    await assert.rejects(
      review.confirmWorkerReviewSnapshot(userId, delegationId, dirty.executionId, {
        reviewId: dirty.snapshot.id,
        expectedTreeHash: dirty.snapshot.treeHash,
        expectedSourceHead: dirty.snapshot.sourceHead,
        expectedWorkerHead: dirty.snapshot.workerHead,
      }),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "source_dirty",
    );
    fs.rmSync(path.join(repoDir, "source-dirty-edge.txt"));
    assert.equal(db.getDelegationWorkerReview(userId, dirty.snapshot.id)?.state, "draft");

    const moved = await execution();
    fs.writeFileSync(path.join(repoDir, "source-moved-edge.txt"), "moved\n");
    runGit(repoDir, ["add", "source-moved-edge.txt"]);
    runGit(repoDir, ["commit", "-m", "source moved edge"]);
    await assert.rejects(
      review.confirmWorkerReviewSnapshot(userId, delegationId, moved.executionId, {
        reviewId: moved.snapshot.id,
        expectedTreeHash: moved.snapshot.treeHash,
        expectedSourceHead: moved.snapshot.sourceHead,
        expectedWorkerHead: moved.snapshot.workerHead,
      }),
      (error: unknown) =>
        codeOf(error)?.status === 409 && codeOf(error)?.code === "source_moved_since_worker",
    );
    assert.equal(db.getDelegationWorkerReview(userId, moved.snapshot.id)?.state, "draft");
    runGit(repoDir, ["switch", "-c", "fixture-source-moved-edge"]);
    runGit(repoDir, ["update-ref", "refs/heads/main", baseCommit]);
    runGit(repoDir, ["switch", "main"]);

    const concurrentConfirms = await execution();
    const confirmInput = {
      reviewId: concurrentConfirms.snapshot.id,
      expectedTreeHash: concurrentConfirms.snapshot.treeHash,
      expectedSourceHead: concurrentConfirms.snapshot.sourceHead,
      expectedWorkerHead: concurrentConfirms.snapshot.workerHead,
    };
    const confirmOutcomes = await Promise.allSettled([
      review.confirmWorkerReviewSnapshot(
        userId,
        delegationId,
        concurrentConfirms.executionId,
        confirmInput,
      ),
      review.confirmWorkerReviewSnapshot(
        userId,
        delegationId,
        concurrentConfirms.executionId,
        confirmInput,
      ),
    ]);
    assert.equal(
      confirmOutcomes.filter((outcome) => outcome.status === "fulfilled").length,
      1,
    );
    assert.equal(codeOf(confirmOutcomes.find((outcome) => outcome.status === "rejected")?.reason)?.code, "review_not_draft");
  });

  test("preserves a candidate ref and readable review receipt after cleanup", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "failed", branch: created.branch });
    fs.writeFileSync(path.join(created.worktreePath, "candidate-edge.txt"), "candidate\n");
    const snapshot = await review.createWorkerReviewSnapshot(userId, delegationId, executionId);
    await review.confirmWorkerReviewSnapshot(userId, delegationId, executionId, {
      reviewId: snapshot.id,
      expectedTreeHash: snapshot.treeHash,
      expectedSourceHead: snapshot.sourceHead,
      expectedWorkerHead: snapshot.workerHead,
    });
    const candidate = await review.createWorkerReviewCandidate(
      userId,
      delegationId,
      executionId,
      snapshot.id,
    );
    assert.equal(branchExists(repoDir, candidate.candidateBranch ?? ""), true);

    const cleaned = await cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId);
    assert.equal(cleaned.state, "completed");
    assert.equal(fs.existsSync(created.worktreePath), false);
    assert.equal(branchExists(repoDir, created.branch), false);
    assert.equal(branchExists(repoDir, candidate.candidateBranch ?? ""), true);
    assert.equal(gitObjectExists(repoDir, candidate.candidateCommit ?? ""), true);
    assert.equal(
      runGit(repoDir, ["rev-parse", `refs/heads/${candidate.candidateBranch}^{tree}`]),
      snapshot.treeHash,
    );

    const latest = review.readLatestWorkerReviewSnapshot(userId, delegationId, executionId);
    assert.equal(latest.state, "candidate_created");
    assert.equal(latest.candidateBranch, candidate.candidateBranch);
    assert.equal(latest.candidateCommit, candidate.candidateCommit);

    const run = workerStore.getCodexWorkerRun(userId, executionId);
    assert.equal(run?.state, "failed");
    assert.equal(run?.worktreeCleanup?.state, "completed");
    assert.match(run?.worktreeCleanup?.claimId ?? "", /^[0-9a-f-]{36}$/);
    assert.equal(JSON.stringify(run?.worktreeCleanup).includes(repoDir), false);
    assert.equal(JSON.stringify(run?.worktreeCleanup).includes(dataDir), false);
    assert.equal(JSON.stringify(cleaned).includes(created.worktreePath), false);
  });

  test("refuses an SSH candidate explicitly without creating a local ref", async () => {
    const sshHostId = "worker-cleanup-ssh-host";
    const sshDelegationId = "worker-cleanup-ssh-delegation";
    db.insertHost(userId, sshHostId, {
      name: "Worker cleanup SSH fixture host",
      kind: "ssh",
      sshTarget: "fixture@127.0.0.1",
      enabled: true,
    });
    db.insertDelegation({
      id: sshDelegationId,
      userId,
      sourceAgentId: "worker-cleanup-agent",
      targetProviderId: "codex",
      targetHostId: sshHostId,
      targetWorkspaceId: workspaceId,
      targetWorkspaceRoot: repoDir,
      taskPrompt: "SSH candidate fixture delegation",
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
    const workerBranch = `aiaw/worker-${sshDelegationId.slice(0, 8)}-${executionId.slice(0, 8)}`;
    seedRun({
      executionId,
      state: "succeeded",
      branch: workerBranch,
      delegationId: sshDelegationId,
      hostId: sshHostId,
    });
    const reviewId = randomUUID();
    assert.ok(
      db.insertDelegationWorkerReview({
        id: reviewId,
        userId,
        delegationId: sshDelegationId,
        executionId,
        snapshotHash: baseCommit,
        treeHash: baseCommit,
        sourceBranch: "main",
        sourceHead: baseCommit,
        workerBranch,
        workerBaseCommit: baseCommit,
        workerHead: baseCommit,
      }),
    );
    assert.ok(
      db.confirmDelegationWorkerReview(userId, reviewId, executionId, {
        treeHash: baseCommit,
        sourceHead: baseCommit,
        workerHead: baseCommit,
      }),
    );
    const candidateBranch = `aiaw/candidate-${reviewId.slice(0, 8)}`;
    await assert.rejects(
      review.createWorkerReviewCandidate(userId, sshDelegationId, executionId, reviewId),
      (error: unknown) =>
        codeOf(error)?.status === 409 && codeOf(error)?.code === "platform_unsupported",
    );
    assert.equal(branchExists(repoDir, candidateBranch), false);
    assert.equal(db.getDelegationWorkerReview(userId, reviewId)?.error, "platform_unsupported");
    assert.equal(db.getDelegationWorkerReview(userId, reviewId)?.state, "confirmed");
  });
});
