import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-apply-"));
process.env.CODEX_HUB_DATA = temp;

const {
  completeDelegationRun,
  createUser,
  db,
  failDelegationRun,
  getDelegationRun,
  insertAgent,
  insertDelegation,
  insertDelegationRun,
  insertHost,
  insertWorkspace,
  savePathMapping,
} = await import("../src/db.js");
const { cleanupDelegationExecution, executeFixtureDelegation } = await import(
  "../src/delegationExecutor.js"
);
const { preflightDelegationApply } = await import("../src/delegationApply.js");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

interface Fixture {
  userId: string;
  delegationId: string;
  repoRoot: string;
  baseBranch: string;
  baseCommit: string;
}

async function createFixture(
  label: string,
  permission: "readonly" | "workspace" | "full" = "workspace",
): Promise<Fixture> {
  const userId = `apply-user-${label}`;
  const repo = path.join(temp, `repo-${label}`);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo], { windowsHide: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# Apply preflight fixture\n");
  git(repo, ["add", "README.md"]);
  git(repo, [
    "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.invalid",
    "commit", "-q", "-m", "fixture base",
  ]);

  const repoRoot = await realpath(repo);
  const baseBranch = git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);

  createUser({ id: userId, username: userId, passwordHash: "fixture", role: "member" });
  const agent = insertAgent(
    userId,
    `apply-agent-${label}`,
    "apply fixture",
    `token-hash-${label}`,
  );
  const host = insertHost(userId, `apply-host-${label}`, {
    name: `local apply fixture ${label}`,
    kind: "local",
  });
  const workspace = insertWorkspace({
    id: `apply-workspace-${label}`,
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
  insertDelegation({
    id: delegationId,
    userId,
    sourceAgentId: agent.id,
    sourceAgentName: agent.name,
    targetProviderId: "codex",
    targetHostId: host.id,
    targetWorkspaceId: workspace.id,
    targetWorkspaceRoot: repoRoot,
    permission,
    acceptanceCommands: [],
    acceptanceProfileIds: [],
    status: "planned",
    timeoutSeconds: 3600,
    expiresAt: Date.now() + 3600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });

  return { userId, delegationId, repoRoot, baseBranch, baseCommit };
}

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-apply-/);
  await rm(target, { recursive: true, force: true });
});

test("ready preflight reports a reviewable execution without mutating it", async () => {
  const fixture = await createFixture("ready");
  const executed = await executeFixtureDelegation(fixture.userId, fixture.delegationId);
  const before = getDelegationRun(fixture.userId, fixture.delegationId);
  assert.ok(before);

  const first = await preflightDelegationApply(fixture.userId, fixture.delegationId);
  assert.equal(first.state, "ready_for_human_confirmation");
  assert.equal(first.revision, "delegation-apply-preflight-v1");
  assert.equal(first.applyMode, "manual_confirmation_only");
  assert.equal(first.executionAuthority, "none");
  assert.equal(first.requiresHumanConfirmation, true);
  assert.deepEqual(first.blockers, []);
  assert.ok(first.checks.length > 0);
  assert.ok(first.checks.every((check) => check.state === "pass"));

  assert.equal(first.source?.repositoryRoot, fixture.repoRoot);
  assert.equal(first.source?.branch, fixture.baseBranch);
  assert.equal(first.source?.commit, fixture.baseCommit);
  assert.equal(first.source?.clean, true);
  assert.equal(first.execution?.status, "completed_with_diff");
  assert.equal(first.execution?.worktreePath, executed.execution.receipt?.worktreePath);
  assert.equal(first.execution?.cleanupStatus, "not_requested");

  const after = getDelegationRun(fixture.userId, fixture.delegationId);
  assert.equal(after?.updatedAt, before.updatedAt);
  assert.equal(after?.cleanupStatus, "not_requested");
  assert.equal(git(fixture.repoRoot, ["rev-parse", "HEAD"]), fixture.baseCommit);
  assert.ok(fs.existsSync(executed.execution.receipt!.worktreePath));

  // Repeated reads recompute the same observations; only evaluatedAt is fresh.
  const second = await preflightDelegationApply(fixture.userId, fixture.delegationId);
  assert.equal(second.state, first.state);
  assert.deepEqual(second.blockers, first.blockers);
  assert.deepEqual(second.checks, first.checks);
  assert.deepEqual(second.source, first.source);
  assert.deepEqual(second.execution, first.execution);
});

test("in-progress and outcome-unknown executions stay unknown, never ready", async () => {
  const fixture = await createFixture("unknown");
  insertDelegationRun({
    delegationId: fixture.delegationId,
    userId: fixture.userId,
    permission: "workspace",
    operationTokenHash: crypto.randomBytes(32).toString("hex"),
    operationTokenExpiresAt: Date.now() + 60_000,
  });

  const queued = await preflightDelegationApply(fixture.userId, fixture.delegationId);
  assert.equal(queued.state, "outcome_unknown");
  assert.ok(queued.blockers.includes("execution_status"));
  assert.ok(queued.blockers.includes("receipt_present"));
  assert.equal(queued.execution?.status, "queued");

  failDelegationRun(
    fixture.userId,
    fixture.delegationId,
    "operation_outcome_unknown",
    "Gateway restarted before execution completed; the worktree was not replayed",
  );
  const unknown = await preflightDelegationApply(fixture.userId, fixture.delegationId);
  assert.equal(unknown.state, "outcome_unknown");
  assert.ok(unknown.blockers.includes("execution_status"));
  assert.ok(unknown.blockers.includes("execution_error"));
  assert.equal(unknown.execution?.status, "failed");
});

test("tampered worktree and foreign branch are blocked without touching them", async () => {
  const fixture = await createFixture("tampered");
  const run = insertDelegationRun({
    delegationId: fixture.delegationId,
    userId: fixture.userId,
    permission: "workspace",
    operationTokenHash: crypto.randomBytes(32).toString("hex"),
    operationTokenExpiresAt: Date.now() + 60_000,
  });
  assert.ok(run);

  const outside = path.join(temp, "outside-apply");
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep\n");
  completeDelegationRun(fixture.userId, fixture.delegationId, {
    baseBranch: fixture.baseBranch,
    baseCommit: fixture.baseCommit,
    branch: "feature/not-a-delegation-branch",
    worktreePath: outside,
    patch: "fixture patch",
    patchTruncated: false,
    stat: "fixture stat",
    changedFiles: ["fixture.txt"],
  });

  const preflight = await preflightDelegationApply(fixture.userId, fixture.delegationId);
  assert.equal(preflight.state, "blocked");
  assert.ok(preflight.blockers.includes("execution_branch"));
  assert.ok(preflight.blockers.includes("branch_exists"));
  assert.ok(preflight.blockers.includes("worktree_path"));
  assert.match(
    preflight.checks.find((check) => check.id === "worktree_path")?.detail ?? "",
    /outside the delegation worktree root/,
  );
  assert.ok(fs.existsSync(path.join(outside, "keep.txt")));
  assert.equal(git(fixture.repoRoot, ["rev-parse", "HEAD"]), fixture.baseCommit);
});

test("dirty source checkout and readonly plans are definite blockers", async () => {
  const dirty = await createFixture("dirty");
  await executeFixtureDelegation(dirty.userId, dirty.delegationId);
  fs.writeFileSync(path.join(dirty.repoRoot, "uncommitted.txt"), "pending\n");

  const dirtyPreflight = await preflightDelegationApply(dirty.userId, dirty.delegationId);
  assert.equal(dirtyPreflight.state, "blocked");
  assert.ok(dirtyPreflight.blockers.includes("source_checkout_clean"));
  assert.equal(dirtyPreflight.source?.clean, false);

  const readonly = await createFixture("readonly", "readonly");
  const readonlyPreflight = await preflightDelegationApply(readonly.userId, readonly.delegationId);
  assert.equal(readonlyPreflight.state, "blocked");
  assert.ok(readonlyPreflight.blockers.includes("permission_writable"));
  assert.ok(readonlyPreflight.blockers.includes("execution_exists"));
  assert.equal(readonlyPreflight.execution, null);
});

test("recorded cleanup blocks a later merge preflight", async () => {
  const fixture = await createFixture("cleanup");
  await executeFixtureDelegation(fixture.userId, fixture.delegationId);
  const cleaned = cleanupDelegationExecution(fixture.userId, fixture.delegationId);
  assert.equal(cleaned.cleanup.status, "cleaned");

  const preflight = await preflightDelegationApply(fixture.userId, fixture.delegationId);
  assert.equal(preflight.state, "blocked");
  assert.ok(preflight.blockers.includes("cleanup_not_started"));
  assert.ok(preflight.blockers.includes("worktree_path"));
  assert.equal(preflight.execution?.cleanupStatus, "cleaned");
});
