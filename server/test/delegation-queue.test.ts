import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-queue-"));
process.env.CODEX_HUB_DATA = temp;

const {
  createUser,
  db,
  getDelegation,
  getDelegationRuntimeRun,
  insertAgent,
  insertDelegation,
  insertDelegationRun,
  insertHost,
  insertWorkspace,
  listDelegationQueueExecutionStatuses,
  listDelegations,
  transitionDelegationRuntimeRun,
} = await import("../src/db.js");
const { projectDelegationQueue, validateDelegationDependencies } = await import(
  "../src/delegationQueue.js"
);
const { candidatesFromQueue, projectDelegationAdmission } = await import(
  "../src/delegationAdmission.js"
);
const { collectDelegationReviewGraph } = await import("../src/delegationReviews.js");
import { seedRuntimeDbFixture } from "./runtime-db-fixture.js";

const now = () => Date.now();

function createOwner(id: string) {
  createUser({ id, username: `owner-${id}`, passwordHash: "fixture", role: "member" });
  const agent = insertAgent(id, `agent-${id}`, "fixture source", crypto.randomUUID());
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
  return { agent, host, workspace };
}

function plan(
  userId: string,
  owner: ReturnType<typeof createOwner>,
  dependsOn: string[] = [],
  target: { hostId: string; workspaceId: string } = {
    hostId: owner.host.id,
    workspaceId: owner.workspace.id,
  },
) {
  return insertDelegation({
    id: crypto.randomUUID(),
    userId,
    sourceAgentId: owner.agent.id,
    sourceAgentName: owner.agent.name,
    targetProviderId: "codex",
    targetHostId: target.hostId,
    targetWorkspaceId: target.workspaceId,
    targetWorkspaceRoot: temp,
    permission: "workspace",
    acceptanceCommands: ["npm test"],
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
  assert.match(path.basename(target), /^workspace-delegation-queue-/);
  await rm(target, { recursive: true, force: true });
});

test("dependency validation is current-user scoped and rejects direct and indirect cycles", () => {
  const owner = createOwner("dependency-a");
  const other = createOwner("dependency-b");
  const base = plan("dependency-a", owner);
  const otherPlan = plan("dependency-b", other);
  const candidate = crypto.randomUUID();

  const valid = validateDelegationDependencies(candidate, [base.id], listDelegations("dependency-a"));
  assert.equal(valid.error, null);
  assert.deepEqual(valid.dependsOn, [base.id]);

  const duplicate = validateDelegationDependencies(
    candidate,
    [base.id, base.id],
    listDelegations("dependency-a"),
  );
  assert.equal(duplicate.error?.code, "dependency_duplicate");

  const self = validateDelegationDependencies(candidate, [candidate], listDelegations("dependency-a"));
  assert.equal(self.error?.code, "dependency_cycle");

  const missing = validateDelegationDependencies(
    candidate,
    ["00000000-0000-4000-8000-000000000000"],
    listDelegations("dependency-a"),
  );
  assert.equal(missing.error?.code, "dependency_not_found");

  // Another user's plan remains indistinguishable from an unknown ID.
  const crossUser = validateDelegationDependencies(
    candidate,
    [otherPlan.id],
    listDelegations("dependency-a"),
  );
  assert.equal(crossUser.error?.code, "dependency_not_found");

  // Simulate a legacy/corrupt row that already forms A -> B -> A. A new plan
  // must not join that graph even though the edge would be valid in isolation.
  const cycleA = plan("dependency-a", owner);
  const cycleB = plan("dependency-a", owner, [cycleA.id]);
  db.prepare("UPDATE delegations SET depends_on = ? WHERE id = ?").run(
    JSON.stringify([cycleB.id]),
    cycleA.id,
  );
  const indirect = validateDelegationDependencies(
    candidate,
    [cycleA.id],
    listDelegations("dependency-a"),
  );
  assert.equal(indirect.error?.code, "dependency_cycle");
});

test("queue projection reports blocked, ready, active and terminal without writes", () => {
  const owner = createOwner("queue-a");
  const base = plan("queue-a", owner);
  const blocked = plan("queue-a", owner, [base.id]);
  const active = plan("queue-a", owner);
  const completed = plan("queue-a", owner);
  const expired = plan("queue-a", owner);
  const canceled = plan("queue-a", owner);
  db.prepare("UPDATE delegations SET status = 'canceled', canceled_at = ? WHERE id = ?").run(
    now(),
    canceled.id,
  );
  db.prepare("UPDATE delegations SET expires_at = ? WHERE id = ?").run(now() - 1, expired.id);

  const queue = projectDelegationQueue(
    listDelegations("queue-a"),
    new Map([
      [active.id, "running"],
      [completed.id, "completed_with_diff"],
    ]),
  );
  const entry = (id: string) => queue.entries.find((row) => row.delegationId === id)!;

  assert.equal(entry(base.id).queueState, "ready");
  assert.equal(entry(blocked.id).queueState, "blocked_by_dependencies");
  assert.deepEqual(entry(blocked.id).blockedByDependencies, [base.id]);
  assert.equal(entry(active.id).queueState, "active");
  assert.equal(entry(completed.id).queueState, "terminal");
  assert.equal(entry(expired.id).queueState, "terminal");
  assert.equal(entry(canceled.id).queueState, "terminal");
  assert.equal(queue.counts.blocked_by_dependencies, 1);
  assert.equal(queue.counts.ready, 1);
  assert.equal(queue.counts.active, 1);
  assert.equal(queue.counts.terminal, 3);

  // A projection cannot mutate the plan that it evaluates as expired.
  assert.equal(getDelegation("queue-a", expired.id)?.status, "planned");
  assert.equal(getDelegation("queue-a", canceled.id)?.status, "canceled");
});

test("persisted runtime rows reserve admission capacity and unknown outcomes stay unresolved", () => {
  const owner = createOwner("runtime-queue");
  const otherHost = insertHost("runtime-queue", "other runtime host", {
    name: "other runtime host",
    kind: "local",
  });
  const otherWorkspace = insertWorkspace({
    id: "runtime-queue-other-workspace",
    userId: "runtime-queue",
    projectId: null,
    hostId: otherHost.id,
    cwd: path.join(temp, "other-runtime-workspace"),
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const running = plan("runtime-queue", owner);
  const sameWorkspace = plan("runtime-queue", owner);
  const independent = plan("runtime-queue", owner, [], {
    hostId: otherHost.id,
    workspaceId: otherWorkspace.id,
  });
  const dependent = plan("runtime-queue", owner, [running.id]);
  seedRuntimeDbFixture(db, {
    executionId: "runtime-queue-execution",
    userId: "runtime-queue",
    delegationId: running.id,
    providerId: "codex",
    hostId: owner.host.id,
    workspaceId: owner.workspace.id,
    adapterVersion: "fixture-v1",
  });
  const inserted = getDelegationRuntimeRun("runtime-queue", "runtime-queue-execution");
  assert.equal(inserted?.state, "queued");

  const dispatching = transitionDelegationRuntimeRun({
    userId: "runtime-queue",
    executionId: inserted!.executionId,
    expectedRevision: inserted!.revision,
    expectedStates: ["queued"],
    nextState: "dispatching",
  });
  assert.equal(dispatching?.state, "dispatching");
  const started = transitionDelegationRuntimeRun({
    userId: "runtime-queue",
    executionId: inserted!.executionId,
    expectedRevision: dispatching!.revision,
    expectedStates: ["dispatching"],
    nextState: "running",
  });
  assert.equal(started?.state, "running");

  // A live execution still occupies its scope even if the original plan expires.
  db.prepare("UPDATE delegations SET expires_at = ? WHERE id = ?").run(now() - 1, running.id);
  const plans = listDelegations("runtime-queue");
  const statuses = listDelegationQueueExecutionStatuses("runtime-queue");
  const queue = projectDelegationQueue(plans, statuses, now());
  const entry = (id: string) => queue.entries.find((row) => row.delegationId === id)!;
  assert.equal(statuses.get(running.id), "running");
  assert.equal(entry(running.id).queueState, "active");
  assert.equal(entry(dependent.id).queueState, "blocked_by_dependencies");
  assert.deepEqual(entry(dependent.id).blockedByDependencies, [running.id]);

  const candidates = candidatesFromQueue(
    plans.map((row) => ({
      id: row.id,
      targetHostId: row.targetHostId,
      targetWorkspaceId: row.targetWorkspaceId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    })),
    queue.entries,
  );
  const admission = projectDelegationAdmission(candidates, {
    computedAt: now(),
    maxParallel: 4,
    maxPerHost: 4,
    maxPerWorkspace: 1,
  });
  assert.equal(admission.admitted.includes(running.id), false);
  assert.equal(
    admission.decisions.find((decision) => decision.delegationId === sameWorkspace.id)?.reason,
    "workspace_capacity",
  );
  assert.equal(admission.admitted.includes(independent.id), true);
  const globalLimitCandidates = candidates.filter(
    (candidate) => candidate.delegationId === running.id || candidate.delegationId === independent.id,
  );
  assert.equal(
    projectDelegationAdmission(globalLimitCandidates, {
      computedAt: now(),
      maxParallel: 1,
      maxPerHost: 4,
      maxPerWorkspace: 4,
    }).decisions.find((decision) => decision.delegationId === independent.id)?.reason,
    "global_capacity",
  );

  const cancelRequested = transitionDelegationRuntimeRun({
    userId: "runtime-queue",
    executionId: inserted!.executionId,
    expectedRevision: started!.revision,
    expectedStates: ["running"],
    nextState: "cancel_requested",
  });
  assert.equal(cancelRequested?.state, "cancel_requested");
  const cancelRequestedQueue = projectDelegationQueue(
    plans,
    listDelegationQueueExecutionStatuses("runtime-queue"),
    now(),
  );
  assert.equal(
    cancelRequestedQueue.entries.find((row) => row.delegationId === running.id)?.queueState,
    "active",
  );
  const lost = transitionDelegationRuntimeRun({
    userId: "runtime-queue",
    executionId: inserted!.executionId,
    expectedRevision: cancelRequested!.revision,
    expectedStates: ["cancel_requested"],
    nextState: "outcome_unknown",
  });
  assert.equal(lost?.state, "outcome_unknown");

  const unknownStatuses = listDelegationQueueExecutionStatuses("runtime-queue");
  const unknownQueue = projectDelegationQueue(plans, unknownStatuses, now());
  assert.equal(unknownQueue.entries.find((row) => row.delegationId === running.id)?.queueState, "unknown");
  assert.deepEqual(
    unknownQueue.entries.find((row) => row.delegationId === dependent.id)?.blockedByDependencies,
    [running.id],
  );
  const unknownGlobalCandidates = globalLimitCandidates.map((candidate) =>
    candidate.delegationId === running.id
      ? {
          ...candidate,
          queueState: "unknown" as const,
          executionStatus: "outcome_unknown" as const,
        }
      : candidate,
  );
  assert.equal(
    projectDelegationAdmission(unknownGlobalCandidates, {
      computedAt: now(),
      maxParallel: 1,
      maxPerHost: 4,
      maxPerWorkspace: 4,
    }).decisions.find((decision) => decision.delegationId === independent.id)?.reason,
    "global_capacity",
  );
  const review = collectDelegationReviewGraph(
    [running.id, dependent.id],
    plans,
    unknownStatuses,
    now(),
  );
  assert.equal(review.nodes.find((node) => node.delegationId === running.id)?.queueState, "unknown");
  assert.equal(
    review.nodes.find((node) => node.delegationId === dependent.id)?.queueState,
    "blocked_by_dependencies",
  );
});

test("legacy outcome-unknown runs stay blocked and reserve global admission capacity", () => {
  const owner = createOwner("legacy-unknown");
  const otherHost = insertHost("legacy-unknown", "independent host", {
    name: "independent host",
    kind: "local",
  });
  const otherWorkspace = insertWorkspace({
    id: "legacy-unknown-independent-workspace",
    userId: "legacy-unknown",
    projectId: null,
    hostId: otherHost.id,
    cwd: path.join(temp, "legacy-unknown-independent"),
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const unknown = plan("legacy-unknown", owner);
  const independent = plan("legacy-unknown", owner, [], {
    hostId: otherHost.id,
    workspaceId: otherWorkspace.id,
  });
  const dependent = plan("legacy-unknown", owner, [unknown.id]);
  const run = insertDelegationRun({
    delegationId: unknown.id,
    userId: "legacy-unknown",
    permission: "workspace",
    operationTokenHash: "a".repeat(64),
    operationTokenExpiresAt: now() + 60_000,
  });
  assert.ok(run);
  db.prepare(
    "UPDATE delegation_runs SET status = 'failed', error_code = 'operation_outcome_unknown' WHERE delegation_id = ?",
  ).run(unknown.id);

  const plans = listDelegations("legacy-unknown");
  const statuses = listDelegationQueueExecutionStatuses("legacy-unknown");
  assert.equal(statuses.get(unknown.id), "outcome_unknown");
  const queue = projectDelegationQueue(plans, statuses, now());
  const entry = (id: string) => queue.entries.find((row) => row.delegationId === id)!;
  assert.equal(entry(unknown.id).queueState, "unknown");
  assert.deepEqual(entry(dependent.id).blockedByDependencies, [unknown.id]);

  const candidates = candidatesFromQueue(
    plans.map((row) => ({
      id: row.id,
      targetHostId: row.targetHostId,
      targetWorkspaceId: row.targetWorkspaceId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    })),
    queue.entries,
  );
  const admission = projectDelegationAdmission(candidates, {
    computedAt: now(),
    maxParallel: 1,
    maxPerHost: 4,
    maxPerWorkspace: 4,
  });
  assert.equal(admission.admitted.includes(unknown.id), false);
  assert.equal(
    admission.decisions.find((decision) => decision.delegationId === independent.id)?.reason,
    "global_capacity",
  );
});

test("legacy fixture insertion refuses a delegation with a structured runtime row", () => {
  const owner = createOwner("execution-exclusion");
  const runtimePlan = plan("execution-exclusion", owner);
  seedRuntimeDbFixture(db, {
    executionId: "execution-exclusion-runtime",
    userId: "execution-exclusion",
    delegationId: runtimePlan.id,
    providerId: "codex",
    hostId: owner.host.id,
    workspaceId: owner.workspace.id,
    adapterVersion: "fixture-v1",
  });
  const runtimeRun = getDelegationRuntimeRun(
    "execution-exclusion",
    "execution-exclusion-runtime",
  );
  assert.ok(runtimeRun);
  assert.equal(
    insertDelegationRun({
      delegationId: runtimePlan.id,
      userId: "execution-exclusion",
      permission: "workspace",
      operationTokenHash: "b".repeat(64),
      operationTokenExpiresAt: now() + 60_000,
    }),
    null,
  );

  const legacyWorkspace = insertWorkspace({
    id: "execution-exclusion-legacy-workspace",
    userId: "execution-exclusion",
    projectId: null,
    hostId: owner.host.id,
    cwd: path.join(temp, "legacy"),
    branch: null,
    kind: "checkout",
    parentWorkspaceId: null,
  });
  const legacyPlan = plan("execution-exclusion", owner, [], {
    hostId: owner.host.id,
    workspaceId: legacyWorkspace.id,
  });
  const legacyRun = insertDelegationRun({
    delegationId: legacyPlan.id,
    userId: "execution-exclusion",
    permission: "workspace",
    operationTokenHash: "c".repeat(64),
    operationTokenExpiresAt: now() + 60_000,
  });
  assert.ok(legacyRun);
});

test("legacy rows default to an empty dependency list and tolerate malformed JSON", () => {
  const owner = createOwner("legacy-a");
  const delegation = plan("legacy-a", owner);
  assert.deepEqual(getDelegation("legacy-a", delegation.id)?.dependsOn, []);

  db.prepare("UPDATE delegations SET depends_on = 'not-json' WHERE id = ?").run(delegation.id);
  assert.deepEqual(getDelegation("legacy-a", delegation.id)?.dependsOn, []);

  db.prepare("UPDATE delegations SET depends_on = ? WHERE id = ?").run(
    JSON.stringify([delegation.id, 7]),
    delegation.id,
  );
  assert.deepEqual(getDelegation("legacy-a", delegation.id)?.dependsOn, [delegation.id]);

  const columns = db.prepare("PRAGMA table_info(delegations)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "depends_on"));
});
