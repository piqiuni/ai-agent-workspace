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
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-diff-data-"));
const repoDir = await mkdtemp(path.join(tempBase, "aiaw-worker-diff-repo-"));
process.env.CODEX_HUB_DATA = dataDir;

const db = await import("../src/db.js");
const workerStore = await import("../src/delegationWorkerStore.js");
const worktrees = await import("../src/delegationWorktree.js");
const workerDiff = await import("../src/delegationWorkerDiff.js");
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

runGit(repoDir, ["init"]);
runGit(repoDir, ["config", "user.email", "fixture@example.test"]);
runGit(repoDir, ["config", "user.name", "Fixture"]);
fs.writeFileSync(path.join(repoDir, "README.md"), "fixture\n");
runGit(repoDir, ["add", "."]);
runGit(repoDir, ["commit", "-m", "fixture"]);
runGit(repoDir, ["branch", "-M", "main"]);
const baseCommit = runGit(repoDir, ["rev-parse", "HEAD"]);

const userId = "worker-diff-user";
const hostId = "worker-diff-host";
const workspaceId = "worker-diff-workspace";
const delegationId = "worker-diff-delegation";

db.createUser({
  id: userId,
  username: userId,
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(userId, "worker-diff-agent", "Diff Fixture", "fixture-token-hash");
db.insertHost(userId, hostId, {
  name: "Worker diff fixture host",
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
  sourceAgentId: "worker-diff-agent",
  targetProviderId: "codex",
  targetHostId: hostId,
  targetWorkspaceId: workspaceId,
  targetWorkspaceRoot: repoDir,
  taskPrompt: "Worker diff fixture delegation",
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

function stateOf(error: unknown): { status: number; code: string } | null {
  if (!error || typeof error !== "object") return null;
  const status = Number((error as { status?: unknown }).status);
  const code = String((error as { code?: unknown }).code ?? "");
  return Number.isInteger(status) && code ? { status, code } : null;
}

async function withWorkerRoute<T>(run: (base: string) => Promise<T>): Promise<T> {
  const app = express();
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
    /* the test process may already have closed the connection */
  }
  for (const target of [dataDir, repoDir]) {
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Codex Worker worktree diff", () => {
  test("returns an empty patch for a clean worktree", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    assert.equal(result.version, "worker-diff-v1");
    assert.equal(result.transport, "local");
    assert.equal(result.branch, created.branch);
    assert.equal(result.baseBranch, "main");
    assert.equal(result.baseCommit, baseCommit);
    assert.equal(result.patch, "");
    assert.equal(result.stat, "");
    assert.deepEqual(result.changedFiles, []);
    assert.equal(result.bytes, 0);
    assert.equal(result.truncated, false);
  });

  test("returns a bounded dirty patch, stat, and changed files without writing", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    fs.writeFileSync(path.join(created.worktreePath, "README.md"), "fixture\nappended\n");
    fs.writeFileSync(
      path.join(created.worktreePath, "notes.txt"),
      [
        "untracked",
        "api_key = sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
        "token=/home/secret/project/token.txt",
        "",
      ].join("\n"),
    );

    const beforeHead = runGit(created.worktreePath, ["rev-parse", "HEAD"]);
    const beforeStatus = runGit(created.worktreePath, ["status", "--porcelain"]);
    const beforeSourceStatus = runGit(repoDir, ["status", "--porcelain"]);
    const beforeIndex = gitIndexBytes(created.worktreePath);

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    const afterIndex = gitIndexBytes(created.worktreePath);
    assert.match(result.patch, /diff --git a\/README\.md b\/README\.md/);
    assert.match(result.patch, /\+appended/);
    assert.match(result.patch, /diff --git a\/notes\.txt b\/notes\.txt/);
    assert.match(result.patch, /--- \/dev\/null/);
    assert.match(result.patch, /\+\+\+ b\/notes\.txt/);
    assert.match(result.patch, /\+untracked/);
    assert.doesNotMatch(result.patch, /sk-proj-/);
    assert.doesNotMatch(result.patch, /\/home\/secret\/project\/token\.txt/);
    assert.match(result.patch, /<redacted>/);
    assert.match(result.patch, /<path>/);
    assert.match(result.stat, /README\.md/);
    assert.match(result.stat, /notes\.txt/);
    assert.deepEqual(result.changedFiles.sort(), ["README.md", "notes.txt"]);
    assert.equal(result.bytes, Buffer.byteLength(result.patch, "utf8"));
    assert.equal(result.truncated, false);
    assert.deepEqual(afterIndex, beforeIndex, "the worktree index must not change");

    assert.equal(runGit(created.worktreePath, ["rev-parse", "HEAD"]), beforeHead);
    assert.equal(runGit(created.worktreePath, ["status", "--porcelain"]), beforeStatus);
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), beforeSourceStatus);
    assert.equal(
      fs.readFileSync(path.join(created.worktreePath, "notes.txt"), "utf8"),
      [
        "untracked",
        "api_key = sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
        "token=/home/secret/project/token.txt",
        "",
      ].join("\n"),
    );
  });

  test("marks a binary untracked file without dumping its bytes", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    fs.writeFileSync(
      path.join(created.worktreePath, "binary.dat"),
      Buffer.from([0, 1, 2, 3, 0, 5]),
    );

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    assert.match(result.patch, /diff --git a\/binary\.dat b\/binary\.dat/);
    assert.match(
      result.patch,
      /Binary files \/dev\/null and b\/binary\.dat differ/,
    );
    assert.doesNotMatch(result.patch, /\u0000/);
    assert.match(result.stat, /binary\.dat \| Bin 0 -> 6 bytes/);
    assert.ok(result.changedFiles.includes("binary.dat"));
    assert.equal(result.truncated, false);
  });

  test("truncates a large untracked file at the total 128 KiB cap", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    fs.writeFileSync(path.join(created.worktreePath, "README.md"), "fixture\ntracked\n");
    const lines = Array.from(
      { length: 18_000 },
      (_, index) => `large-untracked-line-${index}-xxxxxxxxxxxxxxxx`,
    ).join("\n");
    fs.writeFileSync(path.join(created.worktreePath, "large.txt"), `${lines}\n`);

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    assert.equal(result.truncated, true);
    assert.ok(result.bytes <= workerDiff.WORKER_DIFF_MAX_BYTES);
    assert.equal(Buffer.byteLength(result.patch, "utf8"), result.bytes);
    assert.match(result.patch, /diff --git a\/large\.txt b\/large\.txt/);
    assert.match(result.patch, /\+large-untracked-line-0-/);
    assert.match(result.stat, /large\.txt/);
  });

  test("limits untracked review to twenty files and marks the omission", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    for (let index = 0; index < 21; index += 1) {
      fs.writeFileSync(
        path.join(created.worktreePath, `untracked-${index}.txt`),
        `content-${index}\n`,
      );
    }

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    assert.equal(result.truncated, true);
    assert.equal((result.patch.match(/diff --git a\//g) ?? []).length, 20);
    assert.equal(
      result.changedFiles.filter((file) => file.startsWith("untracked-")).length,
      21,
    );
  });

  test("truncates a patch larger than 128 KiB", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    const lines = Array.from({ length: 12_000 }, (_, index) => `line-${index}-xxxxxxxx`).join("\n");
    fs.writeFileSync(path.join(created.worktreePath, "README.md"), `${lines}\n`);

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    assert.equal(result.truncated, true);
    assert.equal(result.bytes, workerDiff.WORKER_DIFF_MAX_BYTES);
    assert.equal(Buffer.byteLength(result.patch, "utf8"), workerDiff.WORKER_DIFF_MAX_BYTES);
    assert.match(result.patch, /^diff --git a\/README\.md/);
  });

  test("redacts credentials and absolute paths from the patch", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });
    fs.writeFileSync(
      path.join(created.worktreePath, "README.md"),
      [
        "fixture",
        "api_key = sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
        "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
        "token=/home/secret/project/token.txt",
        "",
      ].join("\n"),
    );

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      userId,
      delegationId,
      executionId,
    );
    assert.doesNotMatch(result.patch, /sk-proj-/);
    assert.doesNotMatch(result.patch, /Bearer abcdefghijklmnopqrstuvwxyz/);
    assert.doesNotMatch(result.patch, /\/home\/secret\/project\/token\.txt/);
    assert.match(result.patch, /<redacted>/);
    assert.match(result.patch, /<path>/);
  });

  test("rejects non-terminal, cleaned, and missing worktrees", async () => {
    const runningId = randomUUID();
    seedRun({
      executionId: runningId,
      state: "running",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${runningId.slice(0, 8)}`,
    });
    await assert.rejects(
      workerDiff.readCodexWorkerWorktreeDiff(userId, delegationId, runningId),
      (error: unknown) => stateOf(error)?.status === 409 && stateOf(error)?.code === "worker_not_terminal",
    );

    const cleanedId = randomUUID();
    seedRun({
      executionId: cleanedId,
      state: "succeeded",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${cleanedId.slice(0, 8)}`,
      cleanup: { cleanedAt: Date.now(), branch: "aiaw/worker-fixture", removed: true },
    });
    await assert.rejects(
      workerDiff.readCodexWorkerWorktreeDiff(userId, delegationId, cleanedId),
      (error: unknown) => stateOf(error)?.status === 409 && stateOf(error)?.code === "already_cleaned",
    );

    const missingId = randomUUID();
    seedRun({
      executionId: missingId,
      state: "failed",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${missingId.slice(0, 8)}`,
    });
    await assert.rejects(
      workerDiff.readCodexWorkerWorktreeDiff(userId, delegationId, missingId),
      (error: unknown) => stateOf(error)?.status === 409 && stateOf(error)?.code === "worktree_not_found",
    );
  });

  test("rejects a symlinked worktree path outside its private root", async () => {
    const executionId = randomUUID();
    const root = path.join(dataDir, "delegation-worktrees");
    const outside = path.join(tempBase, `aiaw-worker-diff-outside-${executionId}`);
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(
      outside,
      path.join(root, `worker-${executionId}`),
      process.platform === "win32" ? "junction" : "dir",
    );
    seedRun({
      executionId,
      state: "succeeded",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
    });

    await assert.rejects(
      workerDiff.readCodexWorkerWorktreeDiff(userId, delegationId, executionId),
      (error: unknown) => stateOf(error)?.status === 409 && stateOf(error)?.code === "worktree_path_conflict",
    );
    await rm(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test("rejects an execution id that would escape the worktree root", async () => {
    await assert.rejects(
      workerDiff.readCodexWorkerWorktreeDiff(userId, delegationId, "../../escape"),
      (error: unknown) => stateOf(error)?.status === 409 && stateOf(error)?.code === "worktree_path_invalid",
    );
  });
});

describe("Codex Worker worktree diff API", () => {
  test("requires a user and maps terminal state errors", async () => {
    const executionId = randomUUID();
    const created = worktrees.createWorkerWorktree({
      repoRoot: repoDir,
      delegationId,
      executionId,
      baseBranch: "main",
    });
    seedRun({ executionId, state: "succeeded", branch: created.branch });

    const runningId = randomUUID();
    seedRun({
      executionId: runningId,
      state: "running",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${runningId.slice(0, 8)}`,
    });
    const cleanedId = randomUUID();
    seedRun({
      executionId: cleanedId,
      state: "succeeded",
      branch: `aiaw/worker-${delegationId.slice(0, 8)}-${cleanedId.slice(0, 8)}`,
      cleanup: { cleanedAt: Date.now(), branch: "aiaw/worker-fixture", removed: true },
    });

    const route = (id: string): string =>
      `/api/delegations/${encodeURIComponent(delegationId)}/worker/${encodeURIComponent(id)}/diff`;
    const cookie = `ch_session=${auth.createSessionToken(userId)}`;

    await withWorkerRoute(async (base) => {
      const unauthenticated = await fetch(`${base}${route(executionId)}`);
      assert.equal(unauthenticated.status, 401);

      const success = await fetch(`${base}${route(executionId)}`, {
        headers: { cookie },
      });
      assert.equal(success.status, 200);
      const body = (await success.json()) as { version?: string; patch?: string };
      assert.equal(body.version, "worker-diff-v1");
      assert.equal(body.patch, "");

      const running = await fetch(`${base}${route(runningId)}`, {
        headers: { cookie },
      });
      assert.equal(running.status, 409);
      assert.equal(
        ((await running.json()) as { code?: string }).code,
        "worker_not_terminal",
      );

      const cleaned = await fetch(`${base}${route(cleanedId)}`, {
        headers: { cookie },
      });
      assert.equal(cleaned.status, 409);
      assert.equal(
        ((await cleaned.json()) as { code?: string }).code,
        "already_cleaned",
      );

      const missing = await fetch(`${base}${route(randomUUID())}`, {
        headers: { cookie },
      });
      assert.equal(missing.status, 404);
    });
  });
});

type Reply = {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
};

function ok(stdout = ""): Reply {
  return { ok: true, stdout, stderr: "", code: 0, timedOut: false };
}

function failed(code: number | null, stderr: string, timedOut = false): Reply {
  return { ok: false, stdout: "", stderr, code, timedOut };
}

const sshUserId = "worker-diff-ssh-user";
const sshHostId = "worker-diff-ssh-host";
const sshWorkspaceId = "worker-diff-ssh-workspace";
const sshDelegationId = "worker-diff-ssh-delegation";
const SSH_REPO_ROOT = "/srv/workspaces/repo";
const SSH_HOME = "/home/dev";

db.createUser({
  id: sshUserId,
  username: sshUserId,
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(
  sshUserId,
  "worker-diff-ssh-agent",
  "SSH Diff Fixture",
  "fixture-token-hash-ssh",
);
db.insertHost(sshUserId, sshHostId, {
  name: "SSH diff fixture host",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
  enabled: true,
});
db.insertWorkspace({
  id: sshWorkspaceId,
  userId: sshUserId,
  projectId: null,
  hostId: sshHostId,
  cwd: SSH_REPO_ROOT,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
db.savePathMapping({
  userId: sshUserId,
  hostId: sshHostId,
  workspaceId: sshWorkspaceId,
  localRoot: null,
  hostRoot: SSH_REPO_ROOT,
  state: "verified",
  platform: "posix",
  caseSensitivity: "sensitive",
  homePath: SSH_HOME,
  verifiedAt: Date.now(),
  errorCode: null,
  error: null,
});
db.insertDelegation({
  id: sshDelegationId,
  userId: sshUserId,
  sourceAgentId: "worker-diff-ssh-agent",
  targetProviderId: "codex",
  targetHostId: sshHostId,
  targetWorkspaceId: sshWorkspaceId,
  targetWorkspaceRoot: SSH_REPO_ROOT,
  taskPrompt: "SSH diff fixture delegation",
  permission: "workspace",
  acceptanceCommands: [],
  acceptanceProfileIds: [],
  dependsOn: [],
  status: "planned",
  timeoutSeconds: 600,
  expiresAt: Date.now() + 10 * 60_000,
  canceledAt: null,
});

function seedSshRun(executionId: string, state: string): void {
  seedRun({
    executionId,
    state,
    branch: `aiaw/worker-${sshDelegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
    delegationId: sshDelegationId,
    userId: sshUserId,
    hostId: sshHostId,
    workspaceId: sshWorkspaceId,
  });
}

describe("Codex Worker worktree diff over SSH", () => {
  test("bounds and redacts a remote patch from runRemoteAsync", async () => {
    const executionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    seedSshRun(executionId, "succeeded");
    const remoteWorktree = `${SSH_HOME}/.ai-agent-workspace/delegation-worktrees/worker-${executionId}`;
    const commands: string[][] = [];
    const patch = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1,4 @@",
      "-fixture",
      "+fixture",
      "+api_key = sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
      "+token=/home/secret/project/token.txt",
      "",
    ].join("\n");
    const runtime = {
      async runRemoteAsync(
        _config: HostConfig,
        command: string[],
      ): Promise<Reply> {
        commands.push(command);
        const script = String(command[2] ?? "");
        if (script.includes("printf 'root=%s")) {
          return ok(`root=${SSH_REPO_ROOT}\ntarget=${SSH_REPO_ROOT}\n`);
        }
        if (script.includes("printf 'size=%s")) {
          return ok("size=6\nhello\n");
        }
        if (script.includes("printf '%s\\n' \"$real_target\"")) {
          return ok(`${remoteWorktree}\n`);
        }
        if (script.includes("status --porcelain")) {
          return ok(" M README.md\0?? notes.txt\0");
        }
        if (script.includes("diff --stat")) {
          return ok(" README.md | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n");
        }
        if (script.includes("diff --no-color")) return ok(patch);
        return ok();
      },
    };

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      sshUserId,
      sshDelegationId,
      executionId,
      runtime,
    );
    assert.equal(result.transport, "ssh");
    assert.equal(result.branch, `aiaw/worker-${sshDelegationId.slice(0, 8)}-${executionId.slice(0, 8)}`);
    assert.match(result.patch, /diff --git a\/README\.md/);
    assert.doesNotMatch(result.patch, /sk-proj-/);
    assert.doesNotMatch(result.patch, /\/home\/secret\/project\/token\.txt/);
    assert.match(result.patch, /<redacted>/);
    assert.match(result.patch, /<path>/);
    assert.match(result.stat, /README\.md/);
    assert.match(result.stat, /notes\.txt/);
    assert.deepEqual(result.changedFiles, ["README.md", "notes.txt"]);
    assert.match(result.patch, /diff --git a\/notes\.txt b\/notes\.txt/);
    assert.match(result.patch, /\+hello/);
    assert.equal(result.truncated, false);
    assert.ok(commands.some((command) => command[2]?.includes("diff --no-color")));
    assert.ok(commands.every((command) => command[0] === "sh" && command[1] === "-c"));
  });

  test("returns truncated:true for a remote patch above the bound", async () => {
    const executionId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
    seedSshRun(executionId, "succeeded");
    const runtime = {
      async runRemoteAsync(
        _config: HostConfig,
        command: string[],
      ): Promise<Reply> {
        const script = String(command[2] ?? "");
        if (script.includes("exit 6")) {
          return ok(`root=${SSH_REPO_ROOT}\ntarget=${SSH_REPO_ROOT}\n`);
        }
        if (script.includes("exit 4")) {
          return ok(`${SSH_HOME}/.ai-agent-workspace/delegation-worktrees/worker-${executionId}\n`);
        }
        if (script.includes("diff --no-color")) {
          return ok("x".repeat(workerDiff.WORKER_DIFF_MAX_BYTES + 10));
        }
        return ok();
      },
    };

    const result = await workerDiff.readCodexWorkerWorktreeDiff(
      sshUserId,
      sshDelegationId,
      executionId,
      runtime,
    );
    assert.equal(result.truncated, true);
    assert.equal(result.bytes, workerDiff.WORKER_DIFF_MAX_BYTES);
    assert.equal(Buffer.byteLength(result.patch, "utf8"), workerDiff.WORKER_DIFF_MAX_BYTES);
  });

  test("reports an offline SSH Host as host_offline", async () => {
    const executionId = "cccccccc-dddd-eeee-ffff-000000000000";
    seedSshRun(executionId, "succeeded");
    const runtime = {
      async runRemoteAsync(): Promise<Reply> {
        return failed(255, "ssh: connect to host fixture port 22: Connection refused");
      },
    };

    await assert.rejects(
      workerDiff.readCodexWorkerWorktreeDiff(
        sshUserId,
        sshDelegationId,
        executionId,
        runtime,
      ),
      (error: unknown) => stateOf(error)?.status === 502 && stateOf(error)?.code === "host_offline",
    );
  });
});
