import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import express from "express";
import type { HostConfig } from "../src/db.js";

const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-review-data-"));
const repoDir = await mkdtemp(path.join(tempBase, "aiaw-worker-review-repo-"));
process.env.CODEX_HUB_DATA = dataDir;

const db = await import("../src/db.js");
const workerStore = await import("../src/delegationWorkerStore.js");
const worktrees = await import("../src/delegationWorktree.js");
const review = await import("../src/delegationWorkerReview.js");
const auth = await import("../src/auth.js");
const { delegationWorkerRouter } = await import("../src/routes/delegationWorker.js");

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

function gitIndexBytes(cwd: string): Buffer | null {
  const gitDir = runGit(cwd, ["rev-parse", "--absolute-git-dir"]);
  const indexPath = path.join(gitDir, "index");
  return fs.existsSync(indexPath) ? fs.readFileSync(indexPath) : null;
}

function branchExists(cwd: string, branch: string): boolean {
  return spawnSync(
    "git",
    ["-C", cwd, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    { windowsHide: true },
  ).status === 0;
}

function sourceState(cwd: string): {
  branch: string;
  head: string;
  status: string;
  index: Buffer | null;
  readme: Buffer;
  tracked: Buffer;
} {
  return {
    branch: runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    head: runGit(cwd, ["rev-parse", "HEAD"]),
    status: runGit(cwd, ["status", "--porcelain", "--untracked-files=all"]),
    index: gitIndexBytes(cwd),
    readme: fs.readFileSync(path.join(cwd, "README.md")),
    tracked: fs.readFileSync(path.join(cwd, "tracked.txt")),
  };
}

function assertSourceUnchanged(
  before: ReturnType<typeof sourceState>,
  after: ReturnType<typeof sourceState>,
): void {
  assert.equal(after.branch, before.branch, "source branch changed");
  assert.equal(after.head, before.head, "source HEAD changed");
  assert.equal(after.status, before.status, "source status changed");
  assert.deepEqual(after.index, before.index, "source index changed byte-for-byte");
  assert.deepEqual(after.readme, before.readme, "source README changed byte-for-byte");
  assert.deepEqual(after.tracked, before.tracked, "source tracked file changed byte-for-byte");
}

runGit(repoDir, ["init"]);
runGit(repoDir, ["config", "user.email", "fixture@example.test"]);
runGit(repoDir, ["config", "user.name", "Fixture"]);
fs.writeFileSync(path.join(repoDir, "README.md"), "fixture\n");
fs.writeFileSync(path.join(repoDir, "tracked.txt"), "tracked base\n");
runGit(repoDir, ["add", "."]);
runGit(repoDir, ["commit", "-m", "fixture"]);
runGit(repoDir, ["branch", "-M", "main"]);
const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

const userId = "worker-review-user";
const hostId = "worker-review-host";
const workspaceId = "worker-review-workspace";
const delegationId = "worker-review-delegation";

db.createUser({
  id: userId,
  username: userId,
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(userId, "worker-review-agent", "Review Fixture", "fixture-token-hash");
db.insertHost(userId, hostId, {
  name: "Worker review fixture host",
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
  sourceAgentId: "worker-review-agent",
  targetProviderId: "codex",
  targetHostId: hostId,
  targetWorkspaceId: workspaceId,
  targetWorkspaceRoot: repoDir,
  taskPrompt: "Worker review fixture delegation",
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
  branch: string | null;
  userId?: string;
  delegationId?: string;
  hostId?: string;
  workspaceId?: string;
  cleanup?: { cleanedAt: number; branch: string; removed: boolean };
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
        state, revision, cancel_epoch, adapter_version, result_json,
        worktree_cleanup_json, created_at, updated_at)
     VALUES (?, ?, ?, 'codex', ?, ?, ?, 1, 0, 'codex-exec-worker-v1', ?, ?, ?, ?)`,
  ).run(
    input.executionId,
    input.userId ?? userId,
    input.delegationId ?? delegationId,
    input.hostId ?? hostId,
    input.workspaceId ?? workspaceId,
    input.state,
    JSON.stringify(result),
    input.cleanup ? JSON.stringify(input.cleanup) : null,
    now,
    now,
  );
}

function createExecution(): {
  executionId: string;
  worktreePath: string;
  branch: string;
} {
  const executionId = randomUUID();
  const created = worktrees.createWorkerWorktree({
    repoRoot: repoDir,
    delegationId,
    executionId,
    baseBranch: "main",
  });
  seedRun({ executionId, state: "succeeded", branch: created.branch });
  return { executionId, worktreePath: created.worktreePath, branch: created.branch };
}

function codeOf(error: unknown): { status: number; code: string } | null {
  if (!error || typeof error !== "object") return null;
  const status = Number((error as { status?: unknown }).status);
  const code = String((error as { code?: unknown }).code ?? "");
  return Number.isInteger(status) && code ? { status, code } : null;
}

async function withWorkerRoute<T>(run: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const cookies: Record<string, string> = {};
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const separator = part.indexOf("=");
      if (separator <= 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1);
    }
    (req as unknown as { cookies: Record<string, string> }).cookies = cookies;
    next();
  });
  app.use("/api", delegationWorkerRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

after(async () => {
  try {
    db.db.close();
  } catch {
    /* another test run may already have closed the fixture connection */
  }
  for (const target of [dataDir, repoDir]) {
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Codex Worker review snapshots", () => {
  test("hashes tracked, untracked and binary content without touching either checkout", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\nreviewed\n");
    fs.writeFileSync(path.join(execution.worktreePath, "notes.txt"), "untracked review\n");
    fs.writeFileSync(
      path.join(execution.worktreePath, "binary.dat"),
      Buffer.from([0, 1, 2, 3, 0, 5, 255]),
    );
    const sourceBefore = sourceState(repoDir);
    const workerIndexBefore = gitIndexBytes(execution.worktreePath);
    const workerReadmeBefore = fs.readFileSync(path.join(execution.worktreePath, "README.md"));

    const first = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    assert.equal(first.state, "draft");
    assert.equal(first.snapshotHash, first.treeHash);
    assert.match(first.treeHash, /^[0-9a-f]{40,64}$/);
    assert.equal(first.sourceBranch, "main");
    assert.equal(first.sourceHead, baseCommit);
    assert.equal(first.workerBranch, execution.branch);
    assert.equal(first.workerBaseCommit, baseCommit);
    assert.equal(first.workerHead, baseCommit);
    assert.equal(runGit(repoDir, ["cat-file", "-t", first.treeHash]), "tree");

    assert.deepEqual(gitIndexBytes(execution.worktreePath), workerIndexBefore);
    assert.deepEqual(
      fs.readFileSync(path.join(execution.worktreePath, "README.md")),
      workerReadmeBefore,
    );
    assertSourceUnchanged(sourceBefore, sourceState(repoDir));

    const second = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    assert.equal(second.treeHash, first.treeHash, "snapshot tree hash must be stable");
    assertSourceUnchanged(sourceBefore, sourceState(repoDir));
  });

  test("confirms exactly once with all three expected Git identities", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\nconfirm\n");
    const snapshot = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );

    await assert.rejects(
      review.confirmWorkerReviewSnapshot(userId, delegationId, execution.executionId, {
        reviewId: snapshot.id,
        expectedTreeHash: "0".repeat(40),
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      }),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "review_mismatch",
    );
    assert.equal(
      db.getDelegationWorkerReview(userId, snapshot.id)?.state,
      "draft",
      "a mismatch must not consume the one-shot confirmation",
    );

    const confirmed = await review.confirmWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
      {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      },
    );
    assert.equal(confirmed.state, "confirmed");
    assert.ok(confirmed.confirmedAt);

    await assert.rejects(
      review.confirmWorkerReviewSnapshot(userId, delegationId, execution.executionId, {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      }),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "review_not_draft",
    );
  });

  test("revalidates the tree and heads before confirmation", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\none\n");
    const snapshot = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\ntwo\n");

    await assert.rejects(
      review.confirmWorkerReviewSnapshot(userId, delegationId, execution.executionId, {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      }),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "snapshot_changed",
    );
    assert.equal(db.getDelegationWorkerReview(userId, snapshot.id)?.state, "draft");
  });

  test("abandons draft and confirmed reviews without cleanup", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\nabandon\n");
    const snapshot = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    const abandoned = review.abandonWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
      snapshot.id,
    );
    assert.equal(abandoned.state, "abandoned");
    assert.ok(abandoned.abandonedAt);
    assert.ok(fs.existsSync(execution.worktreePath));
    await assert.rejects(
      review.confirmWorkerReviewSnapshot(userId, delegationId, execution.executionId, {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      }),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "review_not_draft",
    );
  });

  test("creates an exact candidate ref while source and worker content stay put", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\ncandidate\n");
    fs.writeFileSync(path.join(execution.worktreePath, "candidate-only.txt"), "candidate\n");
    const snapshot = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    assert.equal(snapshot.sourceHead, snapshot.workerBaseCommit);
    const confirmed = await review.confirmWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
      {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      },
    );
    const sourceBefore = sourceState(repoDir);
    const workerIndexBefore = gitIndexBytes(execution.worktreePath);
    const workerReadmeBefore = fs.readFileSync(path.join(execution.worktreePath, "README.md"));

    const candidate = await review.createWorkerReviewCandidate(
      userId,
      delegationId,
      execution.executionId,
      confirmed.id,
    );
    assert.equal(candidate.state, "candidate_created");
    assert.equal(candidate.candidateBranch, `aiaw/candidate-${candidate.id.slice(0, 8)}`);
    assert.match(candidate.candidateCommit ?? "", /^[0-9a-f]{40,64}$/);
    assert.equal(
      runGit(repoDir, ["rev-parse", `refs/heads/${candidate.candidateBranch}^{tree}`]),
      snapshot.treeHash,
    );
    assert.equal(
      runGit(repoDir, ["rev-parse", `${candidate.candidateCommit}^{}`]),
      candidate.candidateCommit,
    );
    assert.equal(runGit(repoDir, ["rev-parse", `${candidate.candidateCommit}^`]), snapshot.workerHead);
    assert.equal(runGit(repoDir, ["remote"]), "", "the fixture created no remote");

    assertSourceUnchanged(sourceBefore, sourceState(repoDir));
    assert.deepEqual(gitIndexBytes(execution.worktreePath), workerIndexBefore);
    assert.deepEqual(
      fs.readFileSync(path.join(execution.worktreePath, "README.md")),
      workerReadmeBefore,
    );
    assert.ok(fs.existsSync(path.join(execution.worktreePath, "candidate-only.txt")));

    await assert.rejects(
      review.createWorkerReviewCandidate(
        userId,
        delegationId,
        execution.executionId,
        confirmed.id,
      ),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "review_not_confirmed",
    );
    assertSourceUnchanged(sourceBefore, sourceState(repoDir));
  });

  test("rejects an existing candidate ref before writing another", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\ncollision\n");
    const snapshot = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    await review.confirmWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
      {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      },
    );
    const branch = `aiaw/candidate-${snapshot.id.slice(0, 8)}`;
    runGit(repoDir, ["branch", branch, snapshot.sourceHead]);

    await assert.rejects(
      review.createWorkerReviewCandidate(
        userId,
        delegationId,
        execution.executionId,
        snapshot.id,
      ),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "candidate_exists",
    );
    assert.equal(
      db.getDelegationWorkerReview(userId, snapshot.id)?.state,
      "confirmed",
      "a branch collision must not consume candidate creation",
    );
  });

  test("requires the source checkout at the exact Worker base before review and candidate creation", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\nadvanced gate\n");
    const snapshot = await review.createWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
    );
    await review.confirmWorkerReviewSnapshot(
      userId,
      delegationId,
      execution.executionId,
      {
        reviewId: snapshot.id,
        expectedTreeHash: snapshot.treeHash,
        expectedSourceHead: snapshot.sourceHead,
        expectedWorkerHead: snapshot.workerHead,
      },
    );
    const candidateBranch = `aiaw/candidate-${snapshot.id.slice(0, 8)}`;

    fs.writeFileSync(path.join(repoDir, "advanced-after-worker.txt"), "advanced\n");
    runGit(repoDir, ["add", "advanced-after-worker.txt"]);
    runGit(repoDir, ["commit", "-m", "source advanced after worker"]);
    const advancedSource = sourceState(repoDir);
    assert.notEqual(advancedSource.head, baseCommit);
    assert.equal(branchExists(repoDir, candidateBranch), false);

    await assert.rejects(
      review.createWorkerReviewSnapshot(userId, delegationId, execution.executionId),
      (error: unknown) =>
        codeOf(error)?.status === 409 && codeOf(error)?.code === "source_moved_since_worker",
    );
    await assert.rejects(
      review.createWorkerReviewCandidate(
        userId,
        delegationId,
        execution.executionId,
        snapshot.id,
      ),
      (error: unknown) =>
        codeOf(error)?.status === 409 && codeOf(error)?.code === "source_moved_since_worker",
    );
    assert.equal(branchExists(repoDir, candidateBranch), false);
    assertSourceUnchanged(advancedSource, sourceState(repoDir));

    runGit(repoDir, ["switch", "-c", "fixture-source-advanced"]);
    runGit(repoDir, ["update-ref", "refs/heads/main", baseCommit]);
    runGit(repoDir, ["switch", "main"]);
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]), baseCommit);
  });

  test("rejects dirty, moved, cleaned and non-local checkouts", async () => {
    const dirtyExecution = createExecution();
    fs.writeFileSync(path.join(dirtyExecution.worktreePath, "README.md"), "fixture\ndirty\n");
    fs.writeFileSync(path.join(repoDir, "source-dirty.txt"), "dirty\n");
    await assert.rejects(
      review.createWorkerReviewSnapshot(userId, delegationId, dirtyExecution.executionId),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "source_dirty",
    );
    fs.rmSync(path.join(repoDir, "source-dirty.txt"));

    const movedExecution = createExecution();
    runGit(repoDir, ["switch", "-c", "feature/review-source"]);
    await assert.rejects(
      review.createWorkerReviewSnapshot(userId, delegationId, movedExecution.executionId),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "source_branch_mismatch",
    );
    runGit(repoDir, ["switch", "main"]);

    const cleanedExecution = createExecution();
    workerStore.markCodexWorkerWorktreeCleaned(userId, cleanedExecution.executionId, {
      cleanedAt: Date.now(),
      branch: cleanedExecution.branch,
      removed: false,
    });
    await assert.rejects(
      review.createWorkerReviewSnapshot(userId, delegationId, cleanedExecution.executionId),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "already_cleaned",
    );

    const sshUserId = "worker-review-ssh-user";
    const sshHostId = "worker-review-ssh-host";
    const sshWorkspaceId = "worker-review-ssh-workspace";
    const sshDelegationId = "worker-review-ssh-delegation";
    db.createUser({
      id: sshUserId,
      username: sshUserId,
      passwordHash: "fixture",
      role: "admin",
    });
    db.insertAgent(
      sshUserId,
      "worker-review-ssh-agent",
      "SSH Review Fixture",
      "fixture-token-hash-ssh",
    );
    db.insertHost(sshUserId, sshHostId, {
      name: "SSH review fixture host",
      kind: "ssh",
      sshTarget: "fixture@127.0.0.1",
      enabled: true,
    } satisfies HostConfig);
    db.insertWorkspace({
      id: sshWorkspaceId,
      userId: sshUserId,
      projectId: null,
      hostId: sshHostId,
      cwd: "/srv/workspaces/repo",
      branch: "main",
      kind: "checkout",
      parentWorkspaceId: null,
    });
    db.savePathMapping({
      userId: sshUserId,
      hostId: sshHostId,
      workspaceId: sshWorkspaceId,
      localRoot: null,
      hostRoot: "/srv/workspaces/repo",
      state: "verified",
      platform: "posix",
      caseSensitivity: "sensitive",
      homePath: "/home/dev",
      verifiedAt: Date.now(),
      errorCode: null,
      error: null,
    });
    db.insertDelegation({
      id: sshDelegationId,
      userId: sshUserId,
      sourceAgentId: "worker-review-ssh-agent",
      targetProviderId: "codex",
      targetHostId: sshHostId,
      targetWorkspaceId: sshWorkspaceId,
      targetWorkspaceRoot: "/srv/workspaces/repo",
      taskPrompt: "SSH review fixture delegation",
      permission: "workspace",
      acceptanceCommands: [],
      acceptanceProfileIds: [],
      dependsOn: [],
      status: "planned",
      timeoutSeconds: 600,
      expiresAt: Date.now() + 10 * 60_000,
      canceledAt: null,
    });
    const sshExecutionId = randomUUID();
    seedRun({
      executionId: sshExecutionId,
      state: "succeeded",
      branch: `aiaw/worker-${sshDelegationId.slice(0, 8)}-${sshExecutionId.slice(0, 8)}`,
      userId: sshUserId,
      delegationId: sshDelegationId,
      hostId: sshHostId,
      workspaceId: sshWorkspaceId,
    });
    await assert.rejects(
      review.createWorkerReviewSnapshot(sshUserId, sshDelegationId, sshExecutionId),
      (error: unknown) => codeOf(error)?.status === 409 && codeOf(error)?.code === "platform_unsupported",
    );
  });
});

describe("Codex Worker review snapshot API", () => {
  test("creates, reads, confirms, abandons and exposes no apply route", async () => {
    const execution = createExecution();
    fs.writeFileSync(path.join(execution.worktreePath, "README.md"), "fixture\napi\n");
    const route = (suffix = ""): string =>
      `/api/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(
        execution.executionId,
      )}/review${suffix}`;
    const cookie = `ch_session=${auth.createSessionToken(userId)}`;

    await withWorkerRoute(async (base) => {
      const createdResponse = await fetch(`${base}${route()}`, {
        method: "POST",
        headers: { cookie },
      });
      assert.equal(createdResponse.status, 201);
      const created = (await createdResponse.json()) as {
        review: { id: string; treeHash: string; sourceHead: string; workerHead: string; state: string };
      };
      assert.equal(created.review.state, "draft");

      const latestResponse = await fetch(`${base}${route()}`, {
        headers: { cookie },
      });
      assert.equal(latestResponse.status, 200);
      const latest = (await latestResponse.json()) as { review: { id: string } };
      assert.equal(latest.review.id, created.review.id);

      const rejectedConfirm = await fetch(`${base}${route("/confirm")}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          confirm: false,
          reviewId: created.review.id,
          expectedTreeHash: created.review.treeHash,
          expectedSourceHead: created.review.sourceHead,
          expectedWorkerHead: created.review.workerHead,
        }),
      });
      assert.equal(rejectedConfirm.status, 400);
      assert.equal(
        ((await rejectedConfirm.json()) as { code?: string }).code,
        "validation_failed",
      );

      const confirmedResponse = await fetch(`${base}${route("/confirm")}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          reviewId: created.review.id,
          expectedTreeHash: created.review.treeHash,
          expectedSourceHead: created.review.sourceHead,
          expectedWorkerHead: created.review.workerHead,
        }),
      });
      assert.equal(confirmedResponse.status, 200);
      assert.equal(
        ((await confirmedResponse.json()) as { review: { state?: string } }).review.state,
        "confirmed",
      );

      const abandonedResponse = await fetch(`${base}${route("/abandon")}`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ reviewId: created.review.id }),
      });
      assert.equal(abandonedResponse.status, 200);
      assert.equal(
        ((await abandonedResponse.json()) as { review: { state?: string } }).review.state,
        "abandoned",
      );

      const applyResponse = await fetch(
        `${base}/api/delegations/${encodeURIComponent(delegationId)}/apply-preflight`,
        { headers: { cookie } },
      );
      assert.equal(applyResponse.status, 404);
    });
  });
});
