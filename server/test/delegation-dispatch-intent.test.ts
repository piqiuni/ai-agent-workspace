import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-dispatch-"));
process.env.CODEX_HUB_DATA = temp;

const {
  cancelDelegation,
  cancelDelegationDispatchIntent,
  confirmDelegationDispatchIntent,
  createUser,
  db,
  failDelegationRun,
  getDelegation,
  getDelegationDispatchIntent,
  getDelegationRuntimeRun,
  insertAgent,
  insertDelegation,
  insertDelegationDispatchIntent,
  insertDelegationRun,
  insertHost,
  insertWorkspace,
  listDelegationDispatchIntents,
  savePathMapping,
  transitionDelegationRuntimeRun,
} = await import("../src/db.js");
import { seedRuntimeDbFixture } from "./runtime-db-fixture.js";
const {
  evaluateDelegationDispatch,
  publicDelegationDispatchIntent,
} = await import("../src/delegationDispatch.js");

const now = () => Date.now();

function createOwner(id: string, withVerifiedMapping = true) {
  createUser({ id, username: `owner-${id}`, passwordHash: "fixture", role: "member" });
  const agent = insertAgent(id, `agent-${id}`, `agent ${id}`, crypto.randomUUID());
  const host = insertHost(id, `host-${id}`, { name: `host ${id}`, kind: "local" });
  const workspace = insertWorkspace({
    id: `workspace-${id}`,
    userId: id,
    projectId: null,
    hostId: host.id,
    cwd: temp,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  if (withVerifiedMapping) {
    savePathMapping({
      userId: id,
      hostId: host.id,
      workspaceId: workspace.id,
      localRoot: temp,
      hostRoot: temp,
      state: "verified",
      platform: process.platform === "win32" ? "win32" : "posix",
      caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
      homePath: null,
      verifiedAt: now(),
      errorCode: null,
      error: null,
    });
  }
  return { agent, host, workspace };
}

function plan(
  userId: string,
  owner: ReturnType<typeof createOwner>,
  permission: "readonly" | "workspace" | "full" = "workspace",
  dependsOn: string[] = [],
  targetProviderId: "codex" | "agy" | "claude-code" = "codex",
) {
  return insertDelegation({
    id: crypto.randomUUID(),
    userId,
    sourceAgentId: owner.agent.id,
    sourceAgentName: owner.agent.name,
    targetProviderId,
    targetHostId: owner.host.id,
    targetWorkspaceId: owner.workspace.id,
    targetWorkspaceRoot: temp,
    permission,
    acceptanceCommands: [],
    dependsOn,
    status: "planned",
    timeoutSeconds: 3600,
    expiresAt: now() + 3_600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
}

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-dispatch-/);
  await rm(target, { recursive: true, force: true });
});

test("dispatch intent rows are user-scoped and transitions are single-shot", () => {
  const owner = createOwner("dispatch-a");
  const other = createOwner("dispatch-b");
  const first = plan("dispatch-a", owner);
  const second = plan("dispatch-a", owner);

  const created = insertDelegationDispatchIntent({
    delegationId: first.id,
    userId: "dispatch-a",
    status: "queued_for_confirmation",
    blockers: [],
  });
  assert.equal(created?.status, "queued_for_confirmation");
  assert.equal(getDelegationDispatchIntent("dispatch-b", first.id), null);
  assert.equal(listDelegationDispatchIntents("dispatch-b").length, 0);

  assert.equal(confirmDelegationDispatchIntent("dispatch-b", first.id), null);
  assert.equal(cancelDelegationDispatchIntent("dispatch-b", first.id), null);
  const confirmed = confirmDelegationDispatchIntent("dispatch-a", first.id);
  assert.equal(confirmed?.status, "confirmed");
  assert.ok(confirmed?.confirmedAt);
  assert.equal(confirmDelegationDispatchIntent("dispatch-a", first.id), null);
  assert.equal(cancelDelegationDispatchIntent("dispatch-a", first.id), null);

  const queued = insertDelegationDispatchIntent({
    delegationId: second.id,
    userId: "dispatch-a",
    status: "queued_for_confirmation",
    blockers: [],
  });
  assert.equal(queued?.status, "queued_for_confirmation");
  const canceled = cancelDelegationDispatchIntent("dispatch-a", second.id);
  assert.equal(canceled?.status, "canceled");
  assert.ok(canceled?.canceledAt);
  assert.equal(confirmDelegationDispatchIntent("dispatch-a", second.id), null);

  db.prepare("UPDATE delegation_dispatch_intents SET blockers = 'not-json' WHERE delegation_id = ?").run(
    second.id,
  );
  assert.deepEqual(getDelegationDispatchIntent("dispatch-a", second.id)?.blockers, []);
});

test("evaluation blocks readonly, unverified Workspace and missing dependencies", async () => {
  const owner = createOwner("dispatch-eval");
  const readonly = plan("dispatch-eval", owner, "readonly");
  const readonlyEvaluation = await evaluateDelegationDispatch("dispatch-eval", readonly.id);
  assert.equal(readonlyEvaluation.currentState, "blocked");
  assert.ok(readonlyEvaluation.blockers.includes("permission_writable"));

  const otherOwner = createOwner("dispatch-unverified", false);
  const unverified = plan("dispatch-unverified", otherOwner);
  const unverifiedEvaluation = await evaluateDelegationDispatch(
    "dispatch-unverified",
    unverified.id,
  );
  assert.equal(unverifiedEvaluation.currentState, "blocked");
  assert.ok(unverifiedEvaluation.blockers.includes("workspace_mapping"));

  const base = plan("dispatch-eval", owner);
  const dependent = plan("dispatch-eval", owner, "workspace", [base.id]);
  const blockedEvaluation = await evaluateDelegationDispatch("dispatch-eval", dependent.id);
  assert.equal(blockedEvaluation.currentState, "blocked");
  assert.ok(blockedEvaluation.blockers.includes("dependencies_terminal"));
  assert.equal(listDelegationDispatchIntents("dispatch-eval").length, 0);

  cancelDelegation("dispatch-eval", base.id);
  const readyEvaluation = await evaluateDelegationDispatch("dispatch-eval", dependent.id);
  assert.equal(readyEvaluation.currentState, "queued_for_confirmation");
  assert.deepEqual(readyEvaluation.blockers, []);
});

test("structured runtime capability gate distinguishes SSH and WS advertisements", async () => {
  const owner = createOwner("dispatch-capabilities");
  const updateHost = (config: Record<string, unknown>) => {
    db.prepare("UPDATE hosts SET config = ? WHERE id = ?").run(
      JSON.stringify(config),
      owner.host.id,
    );
  };
  const evaluate = () => plan("dispatch-capabilities", owner);

  updateHost({ name: "ssh default", kind: "ssh", sshTarget: "fixture.invalid" });
  const sshDefault = await evaluateDelegationDispatch("dispatch-capabilities", evaluate().id);
  assert.equal(sshDefault.blockers.includes("host_local"), false);
  assert.equal(sshDefault.blockers.includes("provider_supported"), false);

  updateHost({
    name: "ssh codex",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    providers: ["codex"],
  });
  const sshCodex = await evaluateDelegationDispatch("dispatch-capabilities", evaluate().id);
  assert.equal(sshCodex.blockers.includes("host_local"), false);
  assert.equal(sshCodex.blockers.includes("provider_supported"), false);

  updateHost({
    name: "ssh other provider",
    kind: "ssh",
    sshTarget: "fixture.invalid",
    providers: ["claude"],
  });
  const sshOther = await evaluateDelegationDispatch("dispatch-capabilities", evaluate().id);
  assert.equal(sshOther.blockers.includes("host_local"), true);
  assert.equal(sshOther.blockers.includes("provider_supported"), true);

  updateHost({ name: "ws missing capability", kind: "ws", wsUrl: "ws://fixture.invalid" });
  const wsMissing = await evaluateDelegationDispatch("dispatch-capabilities", evaluate().id);
  assert.equal(wsMissing.blockers.includes("host_local"), true);
  assert.equal(wsMissing.blockers.includes("provider_supported"), false);

  updateHost({
    name: "ws codex",
    kind: "ws",
    wsUrl: "ws://fixture.invalid",
    providers: ["codex"],
  });
  const wsCodex = await evaluateDelegationDispatch("dispatch-capabilities", evaluate().id);
  assert.equal(wsCodex.blockers.includes("host_local"), false);
  assert.equal(wsCodex.blockers.includes("provider_supported"), false);

  updateHost({
    name: "local claude",
    kind: "local",
    providers: ["claude-code"],
  });
  const claudePlan = plan("dispatch-capabilities", owner, "workspace", [], "claude-code");
  const claudeEvaluation = await evaluateDelegationDispatch(
    "dispatch-capabilities",
    claudePlan.id,
  );
  assert.equal(claudeEvaluation.blockers.includes("provider_supported"), false);
  assert.equal(claudeEvaluation.blockers.includes("host_local"), true);
  assert.match(
    claudeEvaluation.checks.find((check) => check.id === "host_local")?.detail ?? "",
    /Codex-only/,
  );
});

test("unknown execution outcomes block and are never replayed", async () => {
  const owner = createOwner("dispatch-unknown");
  const base = plan("dispatch-unknown", owner);
  insertDelegationRun({
    delegationId: base.id,
    userId: "dispatch-unknown",
    permission: "workspace",
    operationTokenHash: crypto.randomBytes(32).toString("hex"),
    operationTokenExpiresAt: now() + 60_000,
  });
  failDelegationRun(
    "dispatch-unknown",
    base.id,
    "operation_outcome_unknown",
    "gateway restarted",
  );

  const dependent = plan("dispatch-unknown", owner, "workspace", [base.id]);
  const evaluation = await evaluateDelegationDispatch("dispatch-unknown", dependent.id);
  assert.equal(evaluation.currentState, "blocked");
  assert.ok(evaluation.unknownChecks.includes("dependency_outcome_unknown"));

  const runtimeBase = plan("dispatch-unknown", owner);
  seedRuntimeDbFixture(db, {
    executionId: "dispatch-runtime-unknown-execution",
    userId: "dispatch-unknown",
    delegationId: runtimeBase.id,
    providerId: "codex",
    hostId: owner.host.id,
    workspaceId: owner.workspace.id,
    adapterVersion: "fixture-v1",
  });
  const queuedRuntime = getDelegationRuntimeRun(
    "dispatch-unknown",
    "dispatch-runtime-unknown-execution",
  );
  assert.equal(queuedRuntime?.state, "queued");
  const dispatchingRuntime = transitionDelegationRuntimeRun({
    userId: "dispatch-unknown",
    executionId: queuedRuntime!.executionId,
    expectedRevision: queuedRuntime!.revision,
    expectedStates: ["queued"],
    nextState: "dispatching",
  });
  const unknownRuntime = transitionDelegationRuntimeRun({
    userId: "dispatch-unknown",
    executionId: queuedRuntime!.executionId,
    expectedRevision: dispatchingRuntime!.revision,
    expectedStates: ["dispatching"],
    nextState: "outcome_unknown",
  });
  assert.equal(unknownRuntime?.state, "outcome_unknown");
  const runtimeDependent = plan("dispatch-unknown", owner, "workspace", [runtimeBase.id]);
  const runtimeEvaluation = await evaluateDelegationDispatch(
    "dispatch-unknown",
    runtimeDependent.id,
  );
  assert.equal(runtimeEvaluation.currentState, "blocked");
  assert.ok(runtimeEvaluation.unknownChecks.includes("dependency_outcome_unknown"));

  const ownHost = insertHost("dispatch-unknown", "dispatch-unknown-own-host", {
    name: "dispatch unknown own host",
    kind: "local",
  });
  const ownWorkspace = insertWorkspace({
    id: "dispatch-unknown-own-workspace",
    userId: "dispatch-unknown",
    projectId: null,
    hostId: ownHost.id,
    cwd: temp,
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  savePathMapping({
    userId: "dispatch-unknown",
    hostId: ownHost.id,
    workspaceId: ownWorkspace.id,
    localRoot: temp,
    hostRoot: temp,
    state: "verified",
    platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: null,
    verifiedAt: now(),
    errorCode: null,
    error: null,
  });
  const own = plan("dispatch-unknown", {
    ...owner,
    host: ownHost,
    workspace: ownWorkspace,
  });
  insertDelegationRun({
    delegationId: own.id,
    userId: "dispatch-unknown",
    permission: "workspace",
    operationTokenHash: crypto.randomBytes(32).toString("hex"),
    operationTokenExpiresAt: now() + 60_000,
  });
  failDelegationRun("dispatch-unknown", own.id, "operation_outcome_unknown", "gateway restarted");
  const ownEvaluation = await evaluateDelegationDispatch("dispatch-unknown", own.id);
  assert.equal(ownEvaluation.currentState, "blocked");
  assert.ok(ownEvaluation.unknownChecks.includes("execution_absent"));
  assert.equal(getDelegation("dispatch-unknown", own.id)?.status, "planned");

  const intent = insertDelegationDispatchIntent({
    delegationId: own.id,
    userId: "dispatch-unknown",
    status: "blocked",
    blockers: ownEvaluation.blockers,
  });
  const publicIntent = publicDelegationDispatchIntent(intent!, ownEvaluation);
  assert.equal(publicIntent.status, "blocked");
  assert.equal(publicIntent.currentState, "blocked");
  assert.equal(publicIntent.automaticReplay, false);
  assert.equal(publicIntent.dispatchAuthority, "none");
  assert.deepEqual(publicIntent.recordedBlockers, ownEvaluation.blockers);
});
