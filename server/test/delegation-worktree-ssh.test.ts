import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import type { HostConfig } from "../src/db.js";

const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-ssh-data-"));
process.env.CODEX_HUB_DATA = dataDir;

const {
  DelegationWorktreeError,
  createRemoteWorkerWorktree,
  readRemoteWorkerWorktreeEvidence,
} = await import("../src/delegationWorktree.js");
const cleanup = await import("../src/delegationWorkerCleanup.js");
const db = await import("../src/db.js");
const workerStore = await import("../src/delegationWorkerStore.js");

type Reply = {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
};

const config: HostConfig = {
  name: "ssh worktree fixture",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
  enabled: true,
};

const BASE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const EXECUTION_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function ok(stdout = ""): Reply {
  return { ok: true, stdout, stderr: "", code: 0, timedOut: false };
}

function failed(code: number, stderr: string): Reply {
  return { ok: false, stdout: "", stderr, code, timedOut: false };
}

function comment(command: string[]): string {
  return command.join(" ");
}

function fixtureRuntime(
  reply: (command: string[]) => Reply | undefined,
): {
  commands: string[][];
  runRemoteAsync: (
    config: HostConfig,
    command: string[],
  ) => Promise<Reply>;
} {
  const commands: string[][] = [];
  return {
    commands,
    runRemoteAsync: async (_config, command) => {
      commands.push(command);
      return reply(command) ?? ok();
    },
  };
}

function standardGitReplies(command: string[]): Reply | undefined {
  if (command.includes("--show-toplevel")) return ok("/srv/workspaces/repo");
  if (command.includes("--verify")) return ok(BASE_COMMIT);
  return undefined;
}

const userId = "ssh-worktree-user";
const hostId = "ssh-worktree-host";
const workspaceId = "ssh-worktree-workspace";
const delegationId = "worker-ssh-write";
const REPO_ROOT = "/srv/workspaces/repo";
const HOME_PATH = "/home/dev";

db.createUser({
  id: userId,
  username: userId,
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(userId, "ssh-worktree-agent", "SSH Worktree Fixture", "fixture-token-hash");
db.insertHost(userId, hostId, {
  name: "SSH worktree fixture host",
  kind: "ssh",
  sshTarget: "fixture@127.0.0.1",
  enabled: true,
});
db.insertWorkspace({
  id: workspaceId,
  userId,
  projectId: null,
  hostId,
  cwd: REPO_ROOT,
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
db.savePathMapping({
  userId,
  hostId,
  workspaceId,
  localRoot: null,
  hostRoot: REPO_ROOT,
  state: "verified",
  platform: "posix",
  caseSensitivity: "sensitive",
  homePath: HOME_PATH,
  verifiedAt: Date.now(),
  errorCode: null,
  error: null,
});
db.insertDelegation({
  id: delegationId,
  userId,
  sourceAgentId: "ssh-worktree-agent",
  targetProviderId: "codex",
  targetHostId: hostId,
  targetWorkspaceId: workspaceId,
  targetWorkspaceRoot: REPO_ROOT,
  taskPrompt: "SSH worktree fixture delegation",
  permission: "workspace",
  acceptanceCommands: [],
  acceptanceProfileIds: [],
  dependsOn: [],
  status: "planned",
  timeoutSeconds: 600,
  expiresAt: Date.now() + 10 * 60_000,
  canceledAt: null,
});

const overlapWorkspaceId = "ssh-worktree-overlap-workspace";
const overlapDelegationId = "worker-ssh-overlap";
db.insertWorkspace({
  id: overlapWorkspaceId,
  userId,
  projectId: null,
  hostId,
  cwd: "/srv/workspaces",
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
});
db.savePathMapping({
  userId,
  hostId,
  workspaceId: overlapWorkspaceId,
  localRoot: null,
  hostRoot: "/srv/workspaces",
  state: "verified",
  platform: "posix",
  caseSensitivity: "sensitive",
  homePath: "/srv/workspaces",
  verifiedAt: Date.now(),
  errorCode: null,
  error: null,
});
db.insertDelegation({
  id: overlapDelegationId,
  userId,
  sourceAgentId: "ssh-worktree-agent",
  targetProviderId: "codex",
  targetHostId: hostId,
  targetWorkspaceId: overlapWorkspaceId,
  targetWorkspaceRoot: "/srv/workspaces",
  taskPrompt: "SSH worktree overlap fixture delegation",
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
  workspaceId?: string;
}): void {
  const now = Date.now();
  const result = {
    summary: "fixture",
    changedFiles: [],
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
      worktree: {
        branch: input.branch,
        baseBranch: "main",
        baseCommit: BASE_COMMIT,
        changedFiles: [],
        diffStat: "",
      },
      startedAt: now,
      endedAt: now,
    },
  };
  db.db
    .prepare(
      `INSERT INTO delegation_runtime_runs
         (execution_id, user_id, delegation_id, provider_id, host_id, workspace_id,
          state, revision, cancel_epoch, adapter_version, result_json, created_at, updated_at)
       VALUES (?, ?, ?, 'codex', ?, ?, ?, 1, 0, 'codex-exec-worker-v1', ?, ?, ?)`,
    )
    .run(
      input.executionId,
      userId,
      input.delegationId ?? delegationId,
      hostId,
      input.workspaceId ?? workspaceId,
      input.state,
      JSON.stringify(result),
      now,
      now,
    );
}

function sshFixtureReplies(repoRoot: string, command: string[]): Reply | undefined {
  if (command[0] === "sh") {
    return ok(`root=${repoRoot}\ntarget=${repoRoot}\n`);
  }
  if (command.includes("--show-toplevel")) return ok(repoRoot);
  return undefined;
}

after(async () => {
  try {
    db.db.close();
  } catch {
    /* the test process may already have closed the connection */
  }
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("remote worktree prefers the Host home and launches a detached branch", async () => {
  const runtime = fixtureRuntime(standardGitReplies);
  const info = await createRemoteWorkerWorktree(
    {
      config,
      repoRoot: "/srv/workspaces/repo",
      delegationId: "worker-ssh-write",
      executionId: EXECUTION_ID,
      baseBranch: "main",
      homePath: "/home/dev",
    },
    runtime,
  );

  assert.equal(
    info.worktreePath,
    `/home/dev/.ai-agent-workspace/delegation-worktrees/worker-${EXECUTION_ID}`,
  );
  assert.equal(info.branch, "aiaw/worker-worker-s-aaaaaaaa");
  assert.equal(info.baseBranch, "main");
  assert.equal(info.baseCommit, BASE_COMMIT);

  const add = runtime.commands.find((command) => command.includes("worktree") && command.includes("add"));
  assert.ok(add, "the remote worktree must be created with git worktree add");
  assert.ok(
    comment(add).includes("worktree add -b aiaw/worker-worker-s-aaaaaaaa"),
  );
  assert.ok(comment(add).includes(info.worktreePath));
});

test("remote worktree falls back to a private /tmp root without a Host home", async () => {
  const runtime = fixtureRuntime(standardGitReplies);
  const info = await createRemoteWorkerWorktree(
    {
      config,
      repoRoot: "/srv/workspaces/repo",
      delegationId: "worker-ssh-write",
      executionId: EXECUTION_ID,
      baseBranch: "main",
      homePath: null,
    },
    runtime,
  );
  assert.equal(
    info.worktreePath,
    `/tmp/aiaw-worker-worktrees/worker-${EXECUTION_ID}`,
  );
});

test("remote evidence is repo-relative, bounded and never a Host path", async () => {
  const runtime = fixtureRuntime((command) => {
    if (command.includes("status")) {
      return ok(
        "?? .ai-agent-workspace/ssh-worker-write.txt\n M server/src/index.ts\n",
      );
    }
    if (command.includes("diff")) return ok(" file.ts | 2 +-\n 1 file changed");
    return undefined;
  });
  const evidence = await readRemoteWorkerWorktreeEvidence(
    config,
    `/tmp/aiaw-worker-worktrees/worker-${EXECUTION_ID}`,
    runtime,
  );
  assert.deepEqual(evidence.changedFiles, [
    ".ai-agent-workspace/ssh-worker-write.txt",
    "server/src/index.ts",
  ]);
  assert.match(evidence.diffStat, /file\.ts/);
  assert.equal(evidence.dirty, true);
  assert.equal(evidence.diffStat.includes("/tmp/"), false);
});

test("a failed remote worktree add is an explicit error and cleans up", async () => {
  const runtime = fixtureRuntime((command) => {
    const git = standardGitReplies(command);
    if (git) return git;
    if (command.includes("worktree") && command.includes("add")) {
      return failed(128, "fatal: could not create work tree dir");
    }
    return undefined;
  });

  await assert.rejects(
    () =>
      createRemoteWorkerWorktree(
        {
          config,
          repoRoot: "/srv/workspaces/repo",
          delegationId: "worker-ssh-write",
          executionId: EXECUTION_ID,
          baseBranch: "main",
          homePath: "/home/dev",
        },
        runtime,
      ),
    (error: unknown) =>
      error instanceof DelegationWorktreeError &&
      error.status === 502 &&
      error.code === "git_failed",
  );
  assert.ok(
    runtime.commands.some(
      (command) =>
        command.includes("worktree") && command.includes("remove") && command.includes("--force"),
    ),
    "a partially created worktree should be cleaned up",
  );
});

test("an existing remote worktree is rejected before any Git write", async () => {
  const runtime = fixtureRuntime((command) => {
    const git = standardGitReplies(command);
    if (git) return git;
    if (command[0] === "sh") return failed(1, "");
    return undefined;
  });

  await assert.rejects(
    () =>
      createRemoteWorkerWorktree(
        {
          config,
          repoRoot: "/srv/workspaces/repo",
          delegationId: "worker-ssh-write",
          executionId: EXECUTION_ID,
          baseBranch: "main",
          homePath: "/home/dev",
        },
        runtime,
      ),
    (error: unknown) =>
      error instanceof DelegationWorktreeError &&
      error.status === 409 &&
      error.code === "worktree_path_conflict",
  );
  assert.equal(
    runtime.commands.some((command) => command.includes("add")),
    false,
    "no worktree should be created when the path exists",
  );
});

test("a Workspace below the repository root is rejected", async () => {
  const runtime = fixtureRuntime((command) => {
    if (command.includes("--show-toplevel")) return ok("/srv/workspaces");
    return undefined;
  });
  await assert.rejects(
    () =>
      createRemoteWorkerWorktree(
        {
          config,
          repoRoot: "/srv/workspaces/repo",
          delegationId: "worker-ssh-write",
          executionId: EXECUTION_ID,
          baseBranch: "main",
          homePath: "/home/dev",
        },
        runtime,
      ),
    (error: unknown) =>
      error instanceof DelegationWorktreeError &&
      error.status === 409 &&
      error.code === "workspace_not_repo_root",
  );
});

test("SSH cleanup removes a persisted worktree and branch exactly once", async () => {
  const executionId = randomUUID();
  const branch = `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`;
  seedRun({ executionId, state: "succeeded", branch });
  assert.equal(
    workerStore.getCodexWorkerRun(userId, executionId)?.worktreeCleanup,
    null,
    "a settled worker keeps its worktree until explicit cleanup",
  );

  const runtime = fixtureRuntime((command) =>
    sshFixtureReplies(REPO_ROOT, command),
  );
  const result = await cleanup.cleanupCodexWorkerWorktree(
    userId,
    delegationId,
    executionId,
    runtime,
  );
  assert.equal(result.ok, true);
  assert.equal(result.branch, branch);
  assert.equal(result.removed, true);
  const worktreePath = `/home/dev/.ai-agent-workspace/delegation-worktrees/worker-${executionId}`;
  assert.ok(
    runtime.commands.some(
      (command) =>
        command.includes("worktree") &&
        command.includes("remove") &&
        command.includes(worktreePath),
    ),
    "cleanup must remove the derived remote worktree path",
  );
  assert.ok(
    runtime.commands.some(
      (command) =>
        command.includes("branch") &&
        command.includes("-D") &&
        command.includes(branch),
    ),
    "cleanup must delete the recorded remote branch",
  );
  assert.ok(
    runtime.commands.some((command) => command.includes("--show-toplevel")),
    "cleanup must verify the remote repository root",
  );

  const run = workerStore.getCodexWorkerRun(userId, executionId);
  assert.equal(run?.worktreeCleanup?.branch, branch);
  assert.equal(run?.worktreeCleanup?.removed, true);
  assert.equal(run?.worktreeCleanup?.cleanedAt, result.cleanedAt);

  await assert.rejects(
    () =>
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId, runtime),
    (error: unknown) =>
      error instanceof cleanup.DelegationWorkerCleanupError &&
      error.status === 409 &&
      error.code === "already_cleaned",
  );
});

test("SSH cleanup rejects a non-terminal worker before touching Git", async () => {
  const executionId = randomUUID();
  seedRun({
    executionId,
    state: "running",
    branch: `aiaw/worker-${delegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
  });
  const runtime = fixtureRuntime((command) =>
    sshFixtureReplies(REPO_ROOT, command),
  );
  await assert.rejects(
    () =>
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, executionId, runtime),
    (error: unknown) =>
      error instanceof cleanup.DelegationWorkerCleanupError &&
      error.status === 409 &&
      error.code === "worker_not_terminal",
  );
  assert.deepEqual(runtime.commands, []);
});

test("SSH cleanup rejects an execution id that would escape the worktree root", async () => {
  await assert.rejects(
    () =>
      cleanup.cleanupCodexWorkerWorktree(userId, delegationId, "../../escape"),
    (error: unknown) =>
      error instanceof cleanup.DelegationWorkerCleanupError &&
      error.status === 409 &&
      error.code === "worktree_path_invalid",
  );
});

test("SSH cleanup rejects a derived worktree path that overlaps the checkout", async () => {
  const executionId = randomUUID();
  seedRun({
    executionId,
    state: "succeeded",
    branch: `aiaw/worker-${overlapDelegationId.slice(0, 8)}-${executionId.slice(0, 8)}`,
    delegationId: overlapDelegationId,
    workspaceId: overlapWorkspaceId,
  });
  const runtime = fixtureRuntime((command) =>
    sshFixtureReplies("/srv/workspaces", command),
  );
  await assert.rejects(
    () =>
      cleanup.cleanupCodexWorkerWorktree(
        userId,
        overlapDelegationId,
        executionId,
        runtime,
      ),
    (error: unknown) =>
      error instanceof cleanup.DelegationWorkerCleanupError &&
      error.status === 409 &&
      error.code === "worktree_path_conflict",
  );
  assert.equal(
    runtime.commands.some(
      (command) => command.includes("worktree") && command.includes("remove"),
    ),
    false,
    "an overlapping path must never be removed",
  );
});
