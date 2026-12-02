import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.resolve(here, "../../scripts/fixtures/codex-worker/fake-codex.mjs");
const tempBase = await realpath(tmpdir());
const dataDir = await mkdtemp(path.join(tempBase, "aiaw-worker-data-"));
const workspaceDir = await mkdtemp(path.join(tempBase, "aiaw-worker-workspace-"));
process.env.CODEX_HUB_DATA = dataDir;

const db = await import("../src/db.js");
const supervisor = await import("../src/delegationSupervisor.js");
const workerResult = await import("../src/delegationWorkerResult.js");
const sessionInjection = await import("../src/sessionInjection.js");

after(async () => {
  await supervisor.stopDelegationSupervisor(500);
  try {
    db.db.close();
  } catch {
    /* the test process may already have closed the connection */
  }
  for (const target of [dataDir, workspaceDir]) {
    const resolved = await realpath(target);
    assert.equal(path.dirname(resolved), tempBase);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const userId = "worker-user";
db.createUser({
  id: userId,
  username: "worker-user",
  passwordHash: "fixture",
  role: "admin",
});
db.insertAgent(userId, "worker-agent", "Worker Planner", "fixture-token-hash");

async function createDelegation(
  id: string,
  permission: "workspace" | "full" | "readonly",
  taskPrompt = "Run the fixture worker",
  cwd = workspaceDir,
  branch = "main",
  owner: { userId: string; agentId: string } = {
    userId,
    agentId: "worker-agent",
  },
): Promise<string> {
  const hostId = `worker-host-${id}`;
  const workspaceId = `worker-workspace-${id}`;
  db.insertHost(owner.userId, hostId, {
    name: "Worker fixture host",
    kind: "local",
    codexBin: process.execPath,
    enabled: true,
  });
  db.insertWorkspace({
    id: workspaceId,
    userId: owner.userId,
    projectId: null,
    hostId,
    cwd,
    branch,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const now = Date.now();
  db.savePathMapping({
    userId: owner.userId,
    hostId,
    workspaceId,
    localRoot: cwd,
    hostRoot: cwd,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: path.dirname(cwd),
    verifiedAt: now,
    errorCode: null,
    error: null,
  });
  db.insertDelegation({
    id,
    userId: owner.userId,
    sourceAgentId: owner.agentId,
    targetProviderId: "codex",
    targetHostId: hostId,
    targetWorkspaceId: workspaceId,
    targetWorkspaceRoot: cwd,
    taskPrompt,
    permission,
    acceptanceCommands: [],
    acceptanceProfileIds: [],
    dependsOn: [],
    status: "planned",
    timeoutSeconds: 600,
    expiresAt: now + 10 * 60_000,
    canceledAt: null,
  });
  db.insertDelegationDispatchIntent({
    delegationId: id,
    userId: owner.userId,
    status: "queued_for_confirmation",
    blockers: [],
  });
  assert.ok(db.confirmDelegationDispatchIntent(owner.userId, id));
  return id;
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function launch(mode = "ok"): {
  workerExecutable: { command: string; argsPrefix: string[] };
} {
  return {
    workerExecutable: {
      command: process.execPath,
      argsPrefix: [fixture, `--fixture-mode=${mode}`],
    },
  };
}

describe("delegation worker", { concurrency: 1 }, () => {
test("worker runs out-of-band, bounds result.md and parses tokens used", async () => {
  const delegationId = await createDelegation("worker-success", "workspace");
  const mode = launch();
  const started = await supervisor.startCodexWorker(userId, delegationId, {
    taskPrompt: "fixture prompt",
    workerExecutable: mode.workerExecutable,
  });
  assert.equal(started.execution.state, "running");
  await waitFor(
    () => supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state === "succeeded",
    "worker success",
  );
  const snapshot = supervisor.getWorkerSnapshot(userId, delegationId);
  assert.ok(snapshot);
  assert.equal(snapshot.worker?.tokensUsed, 1234);
  assert.equal(snapshot.worker?.readonlyFallback, true);
  assert.deepEqual(snapshot.worker?.writePolicy, {
    permission: "workspace",
    sandbox: "read-only",
    worktreeRequired: true,
    writable: false,
  });
  assert.equal(snapshot.worker?.worktree, null);
  assert.equal(snapshot.worker?.summaryTruncated, true);
  assert.ok(snapshot.execution.result?.summary?.includes("fixture result"));
  assert.ok((snapshot.execution.result?.summary?.split("\n").length ?? 0) <= 31);
  assert.ok(snapshot.worker?.logBytes.stdout > 0);
  assert.ok(snapshot.worker?.logBytes.result > 0);
  const stdout = supervisor.readWorkerLog(
    userId,
    delegationId,
    snapshot.execution.executionId,
    "stdout",
  );
  assert.match(stdout.text, /tokens used/);
  assert.doesNotMatch(stdout.text, /fixture prompt/);
  assert.doesNotMatch(stdout.text, /fixture-secret/);
  assert.ok(!stdout.text.includes(workspaceDir));
  const tail = supervisor.readWorkerLog(
    userId,
    delegationId,
    snapshot.execution.executionId,
    "stdout",
    0,
    128,
    true,
  );
  assert.ok(tail.size > tail.bytes);
  assert.equal(tail.truncated, false);
  assert.match(tail.text, /tokens used/);
  const result = supervisor.readWorkerLog(
    userId,
    delegationId,
    snapshot.execution.executionId,
    "result",
  );
  const parsed = workerResult.parseWorkerResult(result.text);
  assert.ok(parsed);
  assert.equal(parsed.status, "succeeded");
  assert.equal(parsed.tokensUsed, 1234);
  assert.ok(parsed.summary?.includes("fixture result"));
});

test("worker failure is explicit and never reported as success", async () => {
  const delegationId = await createDelegation("worker-failure", "workspace");
  const mode = launch("fail");
  await supervisor.startCodexWorker(userId, delegationId, {
    taskPrompt: "fail",
    workerExecutable: mode.workerExecutable,
  });
  await waitFor(
    () => supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state === "failed",
    "worker failure",
  );
  const snapshot = supervisor.getWorkerSnapshot(userId, delegationId);
  assert.equal(snapshot?.execution.errorCode, "worker_process_failed");
  assert.match(String(snapshot?.execution.error), /exited/);
});

test("a writable worker runs in an isolated Git worktree", async () => {
  const repo = await mkdtemp(path.join(tempBase, "aiaw-worker-repo-"));
  const git = (args: string[]) => {
    const result = spawnSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(result.status, 0, String(result.stderr ?? "git failed"));
    return String(result.stdout ?? "").trim();
  };
  let worktreePath = "";
  try {
    git(["init"]);
    git(["config", "user.email", "worker@example.com"]);
    git(["config", "user.name", "Worker fixture"]);
    git(["commit", "--allow-empty", "-m", "initial"]);
    git(["branch", "-M", "main"]);

    const delegationId = await createDelegation(
      "worker-write",
      "workspace",
      "write a marker",
      repo,
    );
    const started = await supervisor.startCodexWorker(userId, delegationId, {
      taskPrompt: "write a marker",
      workerExecutable: launch("write").workerExecutable,
    });
    await waitFor(
      () => supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state === "succeeded",
      "writable worker success",
    );
    const snapshot = supervisor.getWorkerSnapshot(userId, delegationId);
    assert.ok(snapshot);
    const worktree = snapshot.worker?.worktree;
    assert.ok(worktree);
    assert.equal(snapshot.worker?.readonlyFallback, false);
    assert.deepEqual(snapshot.worker?.writePolicy, {
      permission: "workspace",
      sandbox: "workspace-write",
      worktreeRequired: true,
      writable: true,
    });
    assert.match(worktree.branch, /^aiaw\/worker-/);
    assert.equal(worktree.baseBranch, "main");
    assert.ok(git(["rev-parse", "--verify", worktree.branch]));
    worktreePath = path.join(
      dataDir,
      "delegation-worktrees",
      `worker-${snapshot.execution.executionId}`,
    );
    assert.ok(
      fs.existsSync(path.join(worktreePath, ".ai-agent-workspace", "worker-write.txt")),
      "the writable worker should create the marker inside its worktree",
    );
    assert.ok(
      worktree.changedFiles.some((file) => file.endsWith("worker-write.txt")),
      "changed files should point at the worktree marker",
    );
    assert.ok(
      snapshot.execution.result?.changedFiles.some((file) =>
        file.endsWith("worker-write.txt"),
      ),
      "the bounded runtime result should carry the changed file",
    );
    const resultLog = supervisor.readWorkerLog(
      userId,
      delegationId,
      snapshot.execution.executionId,
      "result",
    );
    const parsed = workerResult.parseWorkerResult(resultLog.text);
    assert.ok(parsed);
    assert.ok(parsed.changedFiles.some((file) => file.endsWith("worker-write.txt")));
    assert.ok(fs.existsSync(path.join(repo, ".git")));
  } finally {
    if (worktreePath) {
      spawnSync("git", ["-C", repo, "worktree", "remove", "--force", worktreePath], {
        encoding: "utf8",
        windowsHide: true,
      });
    }
    await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("summary injection starts an idle conversation and queues into a running one", async () => {
  const delegationId = await createDelegation("worker-reinject", "workspace");
  const hostId = `worker-host-${delegationId}`;
  const calls: string[] = [];
  const fakeConnection = {
    host: { id: hostId, config: { name: "fixture", kind: "local" } },
    request: async (method: string) => {
      calls.push(method);
      if (method === "thread/turns/list") return { data: [] };
      if (method === "thread/resume") return {};
      if (method === "turn/start") return { turn: { id: "turn-main-1" } };
      throw new Error(`unexpected method ${method}`);
    },
  };
  const started = await sessionInjection.injectSessionText(
    userId,
    hostId,
    "worker-main-session",
    "Codex Worker summary",
    { connection: fakeConnection as never },
  );
  assert.deepEqual(started, { mode: "start", turnId: "turn-main-1" });
  assert.deepEqual(calls, ["thread/turns/list", "thread/resume", "turn/start"]);

  const queueCalls: string[] = [];
  const runningConnection = {
    host: { id: hostId, config: { name: "fixture", kind: "local" } },
    request: async (method: string) => {
      queueCalls.push(method);
      if (method === "thread/turns/list") {
        return { data: [{ id: "turn-running", status: "inProgress" }] };
      }
      if (method === "thread/queue/add") return {};
      throw new Error(`unexpected method ${method}`);
    },
  };
  const queued = await sessionInjection.injectSessionText(
    userId,
    hostId,
    "worker-main-session",
    "Codex Worker summary",
    { connection: runningConnection as never },
  );
  assert.deepEqual(queued, { mode: "queue", turnId: "turn-running" });
  assert.deepEqual(queueCalls, ["thread/turns/list", "thread/queue/add"]);
});

test("canceling a running worker settles canceled and keeps logs", async () => {
  const delegationId = await createDelegation("worker-cancel", "workspace");
  const mode = launch("cancel");
  const started = await supervisor.startCodexWorker(userId, delegationId, {
    taskPrompt: "cancel",
    workerExecutable: mode.workerExecutable,
  });
  await waitFor(
    () =>
      supervisor
        .readWorkerLog(userId, delegationId, started.execution.executionId, "stdout")
        .text.includes("waiting for cancellation"),
    "worker waiting output",
  );
  const canceled = supervisor.cancelCodexWorker(
    userId,
    delegationId,
    started.execution.executionId,
  );
  assert.equal(canceled.execution.state, "cancel_requested");
  await waitFor(
    () => supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state === "canceled",
    "worker canceled",
  );
  const snapshot = supervisor.getWorkerSnapshot(userId, delegationId);
  assert.equal(snapshot?.execution.errorCode, "worker_canceled");
  assert.ok(snapshot?.worker?.logBytes.stdout > 0);
});

test("restart recovery marks an abandoned worker unknown and shutdown stays bounded", async () => {
  const delegationId = await createDelegation("worker-recover", "workspace");
  const mode = launch("cancel");
  await supervisor.startCodexWorker(userId, delegationId, {
    taskPrompt: "leave running",
    workerExecutable: mode.workerExecutable,
  });
  const recovered = db.recoverAbandonedDelegationRuntimeRuns();
  assert.ok(recovered >= 1);
  assert.equal(
    supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state,
    "outcome_unknown",
  );
  const revived = await supervisor.startCodexWorker(userId, delegationId, {
    taskPrompt: "recovered generation",
    workerExecutable: launch().workerExecutable,
  });
  assert.ok(revived.execution.executionId);
  await waitFor(
    () => supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state === "succeeded",
    "recovered worker success",
  );
});

test("continuous mode exposes limits and token budget fuse", async () => {
  const delegationId = await createDelegation("worker-budget", "workspace");
  const mode = launch();
  await supervisor.startCodexWorker(userId, delegationId, {
    taskPrompt: "budget fixture",
    workerExecutable: mode.workerExecutable,
  });
  await waitFor(
    () => supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state === "succeeded",
    "budget worker success",
  );
  const configured = supervisor.configureContinuousMode(userId, {
    enabled: true,
    maxWorkers: 2,
    maxTokens: 1_000,
    maxWallMs: 60_000,
  });
  assert.equal(configured.enabled, true);
  await supervisor.tickContinuous(userId);
  const status = supervisor.continuousStatusForUser(userId);
  assert.equal(status.enabled, true);
  assert.equal(status.paused, true);
  assert.equal(status.lastError, "worker token budget exhausted");
  assert.equal(status.maxRuns, 8);
  assert.equal(status.runsStarted, 0);
  assert.throws(
    () => supervisor.configureContinuousMode(userId, { enabled: true, maxWorkers: Number.NaN }),
    (error: unknown) =>
      error instanceof supervisor.DelegationWorkerError &&
      error.status === 400 &&
      error.code === "validation_failed",
  );
  assert.throws(
    () => supervisor.configureContinuousMode(userId, { enabled: true, maxRuns: 0 }),
    (error: unknown) =>
      error instanceof supervisor.DelegationWorkerError && error.status === 400,
  );
  const disabled = supervisor.configureContinuousMode(userId, { enabled: false });
  assert.equal(disabled.enabled, false);
});

test("continuous scheduler records a rejected candidate and continues", async () => {
  const schedulerUserId = "worker-schedule-user";
  const schedulerAgentId = "worker-schedule-agent";
  db.createUser({
    id: schedulerUserId,
    username: schedulerUserId,
    passwordHash: "fixture",
    role: "admin",
  });
  db.insertAgent(
    schedulerUserId,
    schedulerAgentId,
    "Worker Scheduler",
    "fixture-token-hash-schedule",
  );
  const owner = { userId: schedulerUserId, agentId: schedulerAgentId };
  const rejectedId = await createDelegation(
    "worker-schedule-rejected",
    "workspace",
    "Run the fixture worker",
    workspaceDir,
    "main",
    owner,
  );
  db.deletePathMappingsForHost(schedulerUserId, `worker-host-${rejectedId}`);
  const acceptedId = await createDelegation(
    "worker-schedule-accepted",
    "workspace",
    "Run the fixture worker",
    workspaceDir,
    "main",
    owner,
  );

  const configured = supervisor.configureContinuousMode(schedulerUserId, {
    enabled: true,
    maxWorkers: 2,
    maxRuns: 2,
    maxTokens: 200_000,
    maxWallMs: 60_000,
  });
  assert.equal(configured.enabled, true);

  await supervisor.tickContinuous(schedulerUserId);
  const status = supervisor.continuousStatusForUser(schedulerUserId);
  assert.equal(status.runsStarted, 1);
  assert.match(status.lastError ?? "", /not been verified|verified root|path_unverified/);
  assert.ok((status.lastError?.length ?? 0) < 1_100);
  assert.equal(supervisor.getWorkerSnapshot(schedulerUserId, rejectedId), null);
  const accepted = supervisor.getWorkerSnapshot(schedulerUserId, acceptedId);
  assert.ok(accepted);
  if (
    accepted.execution.state === "queued" ||
    accepted.execution.state === "dispatching" ||
    accepted.execution.state === "running" ||
    accepted.execution.state === "cancel_requested"
  ) {
    supervisor.cancelCodexWorker(
      schedulerUserId,
      acceptedId,
      accepted.execution.executionId,
    );
    await waitFor(
      () => {
        const state = supervisor.getWorkerSnapshot(
          schedulerUserId,
          acceptedId,
        )?.execution.state;
        return state !== "queued" && state !== "dispatching" && state !== "running";
      },
      "scheduled worker cleanup",
    );
  }

  supervisor.configureContinuousMode(schedulerUserId, { enabled: false });
});

test("supervisor shutdown is bounded and leaves no active worker", async () => {
  const startedAt = Date.now();
  await supervisor.stopDelegationSupervisor(1_000);
  assert.ok(Date.now() - startedAt < 3_000);
  assert.equal(supervisor.activeWorkerDebug().length, 0);
});
});
