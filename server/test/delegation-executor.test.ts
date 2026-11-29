import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-executor-"));
process.env.CODEX_HUB_DATA = temp;

const {
  cancelDelegationRun,
  createUser,
  db,
  getDelegationRun,
  insertAgent,
  insertDelegation,
  insertDelegationRun,
  insertHost,
  insertWorkspace,
  recoverAbandonedDelegationRuns,
  savePathMapping,
} = await import("../src/db.js");
const {
  DelegationExecutionError,
  executeFixtureDelegation,
} = await import("../src/delegationExecutor.js");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

function delegationInput(input: {
  id: string;
  userId: string;
  sourceAgentId: string;
  sourceAgentName: string;
  hostId: string;
  workspaceId: string;
  workspaceRoot: string;
  permission: "readonly" | "workspace" | "full";
}) {
  const now = Date.now();
  return {
    id: input.id,
    userId: input.userId,
    sourceAgentId: input.sourceAgentId,
    sourceAgentName: input.sourceAgentName,
    targetProviderId: "codex",
    targetHostId: input.hostId,
    targetWorkspaceId: input.workspaceId,
    targetWorkspaceRoot: input.workspaceRoot,
    permission: input.permission,
    acceptanceCommands: ["npm test"],
    status: "planned",
    timeoutSeconds: 3600,
    expiresAt: now + 3600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  } as const;
}

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-executor-/);
  await rm(target, { recursive: true, force: true });
});

test("fixture executor creates an isolated branch, worktree and reviewable diff receipt", async () => {
  const userId = "executor-user";
  const repo = path.join(temp, "repo");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { windowsHide: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Fixture repository\n");
  git(repo, ["add", "README.md"]);
  git(repo, [
    "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid",
    "commit", "-q", "-m", "fixture base",
  ]);
  const repoRoot = await realpath(repo);
  const baseBranch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);

  createUser({ id: userId, username: "executor-owner", passwordHash: "fixture", role: "member" });
  const agent = insertAgent(userId, "executor-agent", "fixture source", "token-hash");
  const host = insertHost(userId, "executor-host", { name: "local executor", kind: "local" });
  const workspace = insertWorkspace({
    id: "executor-workspace",
    userId,
    projectId: null,
    hostId: host.id,
    cwd: repoRoot,
    branch: baseBranch,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: workspace.id,
    localRoot: repoRoot,
    hostRoot: repoRoot,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });

  const delegationId = crypto.randomUUID();
  insertDelegation(delegationInput({
    id: delegationId,
    userId,
    sourceAgentId: agent.id,
    sourceAgentName: agent.name,
    hostId: host.id,
    workspaceId: workspace.id,
    workspaceRoot: repoRoot,
    permission: "workspace",
  }));

  const executed = await executeFixtureDelegation(userId, delegationId);
  assert.equal(executed.execution.status, "completed_with_diff");
  assert.equal(executed.execution.executor, "fixture");
  assert.equal(executed.execution.permission, "workspace");
  assert.ok(executed.execution.receipt);
  const receipt = executed.execution.receipt!;
  assert.equal(receipt.baseBranch, baseBranch);
  assert.equal(receipt.baseCommit, baseCommit);
  assert.match(receipt.branch, /^aiaw\/delegation-[0-9a-f]{8}-[0-9a-f]{8}$/);
  assert.equal(path.dirname(receipt.worktreePath), path.join(temp, "delegation-worktrees"));
  assert.ok(receipt.changedFiles.some((entry) => entry.endsWith("delegation-" + delegationId.slice(0, 8) + ".md")));
  assert.match(receipt.patch, /Deterministic fixture executor\. No model request was made\./);
  assert.equal(receipt.patchTruncated, false);
  assert.match(receipt.stat, /1 file changed/);
  assert.equal(git(repoRoot, ["rev-parse", "HEAD"]), baseCommit, "source checkout must not be merged or advanced");
  assert.equal(git(receipt.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]), receipt.branch);
  assert.ok(fs.existsSync(path.join(receipt.worktreePath, ".ai-agent-workspace")));

  const run = getDelegationRun(userId, delegationId);
  assert.ok(run);
  assert.equal(
    run.operationTokenHash,
    crypto.createHash("sha256").update(executed.operationToken).digest("hex"),
  );
  assert.notEqual(run.operationTokenHash, executed.operationToken);

  await assert.rejects(
    () => executeFixtureDelegation(userId, delegationId),
    (error) => error instanceof DelegationExecutionError && error.code === "execution_exists",
  );
});

test("executor revalidates permission and mapping before creating a run", async () => {
  const userId = "executor-user";
  const repo = path.join(temp, "repo");
  const repoRoot = await realpath(repo);
  const host = db.prepare("SELECT * FROM hosts WHERE id = 'executor-host'").get() as {
    id: string;
  };
  const readonlyId = crypto.randomUUID();
  insertDelegation(delegationInput({
    id: readonlyId,
    userId,
    sourceAgentId: "executor-agent",
    sourceAgentName: "fixture source",
    hostId: host.id,
    workspaceId: "executor-workspace",
    workspaceRoot: repoRoot,
    permission: "readonly",
  }));
  await assert.rejects(
    () => executeFixtureDelegation(userId, readonlyId),
    (error) => error instanceof DelegationExecutionError && error.code === "permission_denied",
  );
  assert.equal(getDelegationRun(userId, readonlyId), null);

  const changedRoot = path.join(temp, "changed-root");
  fs.mkdirSync(changedRoot);
  savePathMapping({
    userId,
    hostId: host.id,
    workspaceId: "executor-workspace",
    localRoot: changedRoot,
    hostRoot: changedRoot,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
    verifiedAt: Date.now(),
    errorCode: null,
    error: null,
  });
  const changedId = crypto.randomUUID();
  insertDelegation(delegationInput({
    id: changedId,
    userId,
    sourceAgentId: "executor-agent",
    sourceAgentName: "fixture source",
    hostId: host.id,
    workspaceId: "executor-workspace",
    workspaceRoot: repoRoot,
    permission: "workspace",
  }));
  await assert.rejects(
    () => executeFixtureDelegation(userId, changedId),
    (error) => error instanceof DelegationExecutionError && error.code === "path_unverified",
  );
  assert.equal(getDelegationRun(userId, changedId), null);
});

test("queued and running executions are terminated as unknown after restart, never resumed", () => {
  const userId = "executor-user";
  const delegationId = crypto.randomUUID();
  insertDelegation(delegationInput({
    id: delegationId,
    userId,
    sourceAgentId: "executor-agent",
    sourceAgentName: "fixture source",
    hostId: "executor-host",
    workspaceId: "executor-workspace",
    workspaceRoot: path.join(temp, "repo"),
    permission: "workspace",
  }));
  const run = insertDelegationRun({
    delegationId,
    userId,
    permission: "workspace",
    operationTokenHash: crypto.randomBytes(32).toString("hex"),
    operationTokenExpiresAt: Date.now() + 60_000,
  });
  assert.equal(run?.status, "queued");
  assert.equal(recoverAbandonedDelegationRuns(), 1);
  const recovered = getDelegationRun(userId, delegationId);
  assert.equal(recovered?.status, "failed");
  assert.equal(recovered?.errorCode, "operation_outcome_unknown");
  assert.match(String(recovered?.error), /not replayed/);
});

test("canceled execution cannot later be reported as completed", () => {
  const userId = "executor-user";
  const delegationId = crypto.randomUUID();
  insertDelegation(delegationInput({
    id: delegationId,
    userId,
    sourceAgentId: "executor-agent",
    sourceAgentName: "fixture source",
    hostId: "executor-host",
    workspaceId: "executor-workspace",
    workspaceRoot: path.join(temp, "repo"),
    permission: "workspace",
  }));
  insertDelegationRun({
    delegationId,
    userId,
    permission: "workspace",
    operationTokenHash: crypto.randomBytes(32).toString("hex"),
    operationTokenExpiresAt: Date.now() + 60_000,
  });
  assert.equal(cancelDelegationRun(userId, delegationId)?.status, "canceled");
  assert.equal(cancelDelegationRun(userId, delegationId)?.status, "canceled");
});
