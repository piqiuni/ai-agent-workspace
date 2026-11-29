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
  insertAgent,
  insertDelegation,
  insertHost,
  insertWorkspace,
  listDelegations,
} = await import("../src/db.js");
const { projectDelegationQueue, validateDelegationDependencies } = await import(
  "../src/delegationQueue.js"
);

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

function plan(userId: string, owner: ReturnType<typeof createOwner>, dependsOn: string[] = []) {
  return insertDelegation({
    id: crypto.randomUUID(),
    userId,
    sourceAgentId: owner.agent.id,
    sourceAgentName: owner.agent.name,
    targetProviderId: "codex",
    targetHostId: owner.host.id,
    targetWorkspaceId: owner.workspace.id,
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
