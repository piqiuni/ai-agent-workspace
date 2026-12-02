import assert from "node:assert/strict";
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
): Promise<string> {
  const hostId = `worker-host-${id}`;
  const workspaceId = `worker-workspace-${id}`;
  db.insertHost(userId, hostId, {
    name: "Worker fixture host",
    kind: "local",
    codexBin: process.execPath,
    enabled: true,
  });
  db.insertWorkspace({
    id: workspaceId,
    userId,
    projectId: null,
    hostId,
    cwd: workspaceDir,
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const now = Date.now();
  db.savePathMapping({
    userId,
    hostId,
    workspaceId,
    localRoot: workspaceDir,
    hostRoot: workspaceDir,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: path.dirname(workspaceDir),
    verifiedAt: now,
    errorCode: null,
    error: null,
  });
  db.insertDelegation({
    id,
    userId,
    sourceAgentId: "worker-agent",
    targetProviderId: "codex",
    targetHostId: hostId,
    targetWorkspaceId: workspaceId,
    targetWorkspaceRoot: workspaceDir,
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
    userId,
    status: "queued_for_confirmation",
    blockers: [],
  });
  assert.ok(db.confirmDelegationDispatchIntent(userId, id));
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

function launch(env: Record<string, string> = {}): {
  workerExecutable: { command: string; argsPrefix: string[] };
  restore: () => void;
} {
  const previous = process.env.FAKE_CODEX_WORKER_MODE;
  process.env.FAKE_CODEX_WORKER_MODE = env.FAKE_CODEX_WORKER_MODE ?? "ok";
  return {
    workerExecutable: { command: process.execPath, argsPrefix: [fixture] },
    restore: () => {
      if (previous === undefined) delete process.env.FAKE_CODEX_WORKER_MODE;
      else process.env.FAKE_CODEX_WORKER_MODE = previous;
    },
  };
}

describe("delegation worker", { concurrency: 1 }, () => {
test("worker runs out-of-band, bounds result.md and parses tokens used", async () => {
  const delegationId = await createDelegation("worker-success", "workspace");
  const mode = launch();
  try {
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
  } finally {
    mode.restore();
  }
});

test("worker failure is explicit and never reported as success", async () => {
  const delegationId = await createDelegation("worker-failure", "workspace");
  const mode = launch({ FAKE_CODEX_WORKER_MODE: "fail" });
  try {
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
  } finally {
    mode.restore();
  }
});

test("canceling a running worker settles canceled and keeps logs", async () => {
  const delegationId = await createDelegation("worker-cancel", "workspace");
  const mode = launch({ FAKE_CODEX_WORKER_MODE: "cancel" });
  try {
    const started = await supervisor.startCodexWorker(userId, delegationId, {
      taskPrompt: "cancel",
      workerExecutable: mode.workerExecutable,
    });
    await waitFor(
      () =>
        supervisor
          .readWorkerLog(
            userId,
            delegationId,
            started.execution.executionId,
            "stdout",
          )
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
  } finally {
    mode.restore();
  }
});

test("restart recovery marks an abandoned worker unknown and shutdown stays bounded", async () => {
  const delegationId = await createDelegation("worker-recover", "workspace");
  const mode = launch({ FAKE_CODEX_WORKER_MODE: "cancel" });
  try {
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
  } finally {
    mode.restore();
  }
});

test("continuous mode exposes limits and token budget fuse", async () => {
  const delegationId = await createDelegation("worker-budget", "workspace");
  const mode = launch();
  try {
    await supervisor.startCodexWorker(userId, delegationId, {
      taskPrompt: "budget fixture",
      workerExecutable: mode.workerExecutable,
    });
    await waitFor(
      () =>
        supervisor.getWorkerSnapshot(userId, delegationId)?.execution.state ===
        "succeeded",
      "budget worker success",
    );
  } finally {
    mode.restore();
  }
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
  const disabled = supervisor.configureContinuousMode(userId, { enabled: false });
  assert.equal(disabled.enabled, false);
});

test("supervisor shutdown is bounded and leaves no active worker", async () => {
  const startedAt = Date.now();
  await supervisor.stopDelegationSupervisor(1_000);
  assert.ok(Date.now() - startedAt < 3_000);
  assert.equal(supervisor.activeWorkerDebug().length, 0);
});
});
