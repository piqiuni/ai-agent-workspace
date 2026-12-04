import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-delegation-review-"));
process.env.CODEX_HUB_DATA = temp;

const {
  cancelDelegationReview,
  confirmDelegationReview,
  createUser,
  db,
  getDelegation,
  getDelegationReview,
  insertAgent,
  insertDelegation,
  insertDelegationReview,
  insertHost,
  insertWorkspace,
  listDelegationReviews,
  listDelegations,
} = await import("../src/db.js");
const {
  collectDelegationReviewGraph,
  terminalReviewPlanIds,
} = await import("../src/delegationReviews.js");
const { projectDelegationReviewRounds } = await import(
  "../src/delegationReviewRounds.js"
);
const { RUNTIME_RESULT_SUMMARY_LIMIT } = await import(
  "../src/delegationRuntime.js"
);

const now = () => Date.now();

function createOwner(id: string) {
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
  return { agent, host, workspace };
}

function plan(
  userId: string,
  owner: ReturnType<typeof createOwner>,
  dependsOn: string[] = [],
  source: { hostId?: string; sessionId?: string } = {},
) {
  return insertDelegation({
    id: crypto.randomUUID(),
    userId,
    sourceAgentId: owner.agent.id,
    sourceAgentName: owner.agent.name,
    sourceHostId: source.hostId ?? null,
    sourceSessionId: source.sessionId ?? null,
    targetProviderId: "codex",
    targetHostId: owner.host.id,
    targetWorkspaceId: owner.workspace.id,
    targetWorkspaceRoot: temp,
    permission: "workspace",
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

function review(
  userId: string,
  owner: ReturnType<typeof createOwner>,
  planIds: string[],
  maxRounds = 2,
) {
  return insertDelegationReview({
    id: crypto.randomUUID(),
    userId,
    aggregationAgentId: owner.agent.id,
    aggregationAgentName: owner.agent.name,
    maxRounds,
    planIds,
  });
}

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-delegation-review-/);
  await rm(target, { recursive: true, force: true });
});

test("review rows are user scoped and confirmation is a single explicit transition", () => {
  const owner = createOwner("review-a");
  const other = createOwner("review-b");
  const first = plan("review-a", owner);
  const second = plan("review-a", owner);
  const created = review("review-a", owner, [first.id, second.id]);

  assert.equal(created.status, "pending_confirmation");
  assert.equal(created.maxRounds, 2);
  assert.deepEqual(created.planIds, [first.id, second.id]);
  assert.deepEqual(listDelegationReviews("review-a").map((row) => row.id), [created.id]);
  assert.equal(listDelegationReviews("review-b").length, 0);
  assert.equal(getDelegationReview("review-b", created.id), null);

  assert.equal(confirmDelegationReview("review-b", created.id), null);
  assert.equal(cancelDelegationReview("review-b", created.id), null);

  const confirmed = confirmDelegationReview("review-a", created.id);
  assert.equal(confirmed?.status, "confirmed");
  assert.ok(confirmed?.confirmedAt);
  // A second confirmation cannot move the timestamp or reopen the row.
  const repeated = confirmDelegationReview("review-a", created.id);
  assert.equal(repeated?.status, "confirmed");
  assert.equal(repeated?.confirmedAt, confirmed?.confirmedAt);
  assert.equal(cancelDelegationReview("review-a", created.id)?.status, "confirmed");
});

test("cancel is pending-only and malformed stored plan lists fall back to empty", () => {
  const owner = createOwner("review-cancel");
  const first = plan("review-cancel", owner);
  const created = review("review-cancel", owner, [first.id]);
  const canceled = cancelDelegationReview("review-cancel", created.id);
  assert.equal(canceled?.status, "canceled");
  assert.ok(canceled?.canceledAt);
  assert.equal(confirmDelegationReview("review-cancel", created.id)?.status, "canceled");

  db.prepare("UPDATE delegation_reviews SET plan_ids = 'not-json' WHERE id = ?").run(created.id);
  assert.deepEqual(getDelegationReview("review-cancel", created.id)?.planIds, []);
  db.prepare("UPDATE delegation_reviews SET plan_ids = ? WHERE id = ?").run(
    JSON.stringify([first.id, 7]),
    created.id,
  );
  assert.deepEqual(getDelegationReview("review-cancel", created.id)?.planIds, [first.id]);
});

test("graph projection joins current plans and queue posture without writes", () => {
  const owner = createOwner("review-graph");
  const base = plan("review-graph", owner);
  const dependent = plan("review-graph", owner, [base.id]);
  const expired = plan("review-graph", owner);
  db.prepare("UPDATE delegations SET expires_at = ? WHERE id = ?").run(now() - 1, expired.id);

  const graph = collectDelegationReviewGraph(
    [dependent.id, base.id, expired.id, "00000000-0000-4000-8000-000000000000"],
    listDelegations("review-graph"),
    new Map([[base.id, "completed_with_diff"]]),
  );

  assert.deepEqual(
    graph.nodes.map((node) => node.delegationId),
    [dependent.id, base.id, expired.id],
  );
  assert.equal(graph.nodes[0].queueState, "ready");
  assert.equal(graph.nodes[1].queueState, "terminal");
  assert.equal(graph.nodes[2].queueState, "terminal");
  assert.deepEqual(graph.edges, [{ from: dependent.id, to: base.id }]);
  assert.deepEqual(graph.unresolvedPlanIds, ["00000000-0000-4000-8000-000000000000"]);
  assert.equal(graph.counts.ready, 1);
  assert.equal(graph.counts.terminal, 2);

  // Projection cannot expire or otherwise rewrite the plan rows it evaluates.
  assert.equal(getDelegation("review-graph", expired.id)?.status, "planned");

  assert.deepEqual(terminalReviewPlanIds([base.id, expired.id], listDelegations("review-graph")), [
    expired.id,
  ]);
});

test("confirmed review projects deterministic rounds 1-3 without advancing plans", () => {
  const owner = createOwner("review-rounds");
  const first = plan("review-rounds", owner);
  const second = plan("review-rounds", owner, [first.id]);
  const third = plan("review-rounds", owner, [second.id]);
  const fourth = plan("review-rounds", owner, [third.id]);
  const created = review(
    "review-rounds",
    owner,
    [first.id, second.id, third.id, fourth.id],
    3,
  );
  const confirmed = confirmDelegationReview("review-rounds", created.id);
  const plans = listDelegations("review-rounds");
  const beforeRows = plans.map((entry) => [entry.id, entry.status, entry.updatedAt]);

  for (const maxRounds of [1, 2, 3]) {
    const projection = projectDelegationReviewRounds({
      review: { status: "confirmed", planIds: created.planIds, maxRounds },
      plans,
      executionStatuses: new Map([[first.id, "succeeded"]]),
      workers: new Map(),
      computedAt: now(),
    });
    assert.equal(projection.state, "round_ready");
    assert.equal(projection.rounds.length, maxRounds);
  }

  const projection = projectDelegationReviewRounds({
    review: { status: "confirmed", planIds: created.planIds, maxRounds: 3 },
    plans,
    executionStatuses: new Map([[first.id, "succeeded"]]),
    workers: new Map(),
    computedAt: now(),
  });
  assert.deepEqual(
    projection.rounds.map((round) => ({
      index: round.index,
      status: round.status,
      planIds: round.planIds,
    })),
    [
      { index: 1, status: "complete", planIds: [first.id] },
      { index: 2, status: "ready", planIds: [second.id] },
      { index: 3, status: "observing", planIds: [third.id, fourth.id] },
    ],
  );
  assert.deepEqual(
    projection.plans.map((entry) => [entry.planId, entry.status, entry.roundIndex]),
    [
      [first.id, "complete", 1],
      [second.id, "ready", 2],
      [third.id, "observing", 3],
      [fourth.id, "observing", 3],
    ],
  );

  const reread = getDelegationReview("review-rounds", created.id);
  assert.equal(reread?.updatedAt, confirmed?.updatedAt);
  assert.equal(getDelegation("review-rounds", first.id)?.status, "planned");
  assert.deepEqual(
    listDelegations("review-rounds").map((entry) => [
      entry.id,
      entry.status,
      entry.updatedAt,
    ]),
    beforeRows,
  );
});

test("failed, unknown, canceled, expired, and missing dependencies block descendants", () => {
  const owner = createOwner("review-blocked");
  const failed = plan("review-blocked", owner);
  const failedDependent = plan("review-blocked", owner, [failed.id]);
  const unknown = plan("review-blocked", owner);
  const unknownDependent = plan("review-blocked", owner, [unknown.id]);
  const canceled = plan("review-blocked", owner);
  const canceledDependent = plan("review-blocked", owner, [canceled.id]);
  const expired = plan("review-blocked", owner);
  const expiredDependent = plan("review-blocked", owner, [expired.id]);
  const missingDependent = plan("review-blocked", owner, [
    expiredDependent.id,
    "not-a-plan",
  ]);
  db.prepare("UPDATE delegations SET status = 'canceled' WHERE id = ?").run(canceled.id);
  db.prepare("UPDATE delegations SET expires_at = ? WHERE id = ?").run(
    now() - 1,
    expired.id,
  );

  const projection = projectDelegationReviewRounds({
    review: {
      status: "confirmed",
      planIds: [
        failed.id,
        failedDependent.id,
        unknown.id,
        unknownDependent.id,
        canceled.id,
        canceledDependent.id,
        expired.id,
        expiredDependent.id,
        missingDependent.id,
      ],
      maxRounds: 3,
    },
    plans: listDelegations("review-blocked"),
    executionStatuses: new Map([
      [failed.id, "failed"],
      [unknown.id, "outcome_unknown"],
    ]),
    workers: new Map(),
    computedAt: now(),
  });

  assert.equal(projection.state, "blocked");
  assert.deepEqual(
    projection.rounds[0].blockedBy.map((entry) => entry.reason),
    [
      "runtime_failed",
      "runtime_outcome_unknown",
      "plan_canceled",
      "plan_expired",
    ],
  );
  assert.deepEqual(
    projection.rounds[1].blockedBy.map((entry) => entry.reason),
    [
      "dependency_failed",
      "dependency_outcome_unknown",
      "dependency_canceled",
      "dependency_expired",
    ],
  );
  assert.equal(projection.rounds[2].blockedBy[0].reason, "dependency_missing");
});

test("summary projection uses only bounded worker evidence and the bound source", () => {
  const owner = createOwner("review-summary");
  const available = plan("review-summary", owner, [], {
    hostId: owner.host.id,
    sessionId: "source-session-available",
  });
  const unbound = plan("review-summary", owner);
  const empty = plan("review-summary", owner, [], {
    hostId: owner.host.id,
    sessionId: "source-session-empty",
  });
  const observing = plan("review-summary", owner, [], {
    hostId: owner.host.id,
    sessionId: "source-session-observing",
  });
  const failed = plan("review-summary", owner, [], {
    hostId: owner.host.id,
    sessionId: "source-session-failed",
  });
  const executionId = crypto.randomUUID();
  const workerResult = {
    version: "worker-result-v1",
    status: "succeeded",
    changedFiles: Array.from({ length: 520 }, (_, index) => `server/file-${index}.ts`),
    commands: ["npm test"],
    tests: [
      ...Array.from({ length: 205 }, (_, index) => `test ${index}`),
      "x".repeat(513),
    ],
    failureReason: null,
    tokensUsed: 42,
    summary: "s".repeat(RUNTIME_RESULT_SUMMARY_LIMIT + 500),
  };
  const summaryReturn = {
    version: 1,
    executionId,
    delegationId: available.id,
    sourceHostId: owner.host.id,
    sourceSessionId: "source-session-available",
    summaryDigest: `sha256:${"a".repeat(64)}`,
    clientMessageId: crypto.randomUUID(),
    state: "accepted",
    preparedAt: 1,
    sendingAt: 2,
    acceptedAt: 3,
    outcomeUnknownAt: null,
    blockedAt: null,
    ackMode: "queue",
    turnId: "turn-summary",
    errorCode: null,
    error: null,
    updatedAt: 3,
  };

  const projection = projectDelegationReviewRounds({
    review: {
      status: "confirmed",
      planIds: [available.id, unbound.id, empty.id, observing.id, failed.id],
      maxRounds: 1,
    },
    plans: listDelegations("review-summary"),
    executionStatuses: new Map([
      [available.id, "succeeded"],
      [unbound.id, "succeeded"],
      [empty.id, "succeeded"],
      [observing.id, "running"],
      [failed.id, "failed"],
    ]),
    workers: new Map([
      [
        available.id,
        {
          delegationId: available.id,
          executionId,
          state: "succeeded",
          result: {
            summary: workerResult.summary,
            changedFiles: workerResult.changedFiles,
            artifactRefs: [],
            errorCode: null,
            error: null,
            collectedAt: 1,
          },
          summaryReturn,
          workerResult,
        },
      ],
      [
        unbound.id,
        {
          delegationId: unbound.id,
          executionId: crypto.randomUUID(),
          state: "succeeded",
          result: {
            summary: "unbound worker summary",
            changedFiles: [],
            artifactRefs: [],
            errorCode: null,
            error: null,
            collectedAt: 1,
          },
          summaryReturn: null,
          workerResult: null,
        },
      ],
      [
        empty.id,
        {
          delegationId: empty.id,
          executionId: crypto.randomUUID(),
          state: "succeeded",
          result: null,
          summaryReturn: null,
          workerResult: null,
        },
      ],
      [
        observing.id,
        {
          delegationId: observing.id,
          executionId: crypto.randomUUID(),
          state: "running",
          result: null,
          summaryReturn: null,
          workerResult: null,
        },
      ],
      [
        failed.id,
        {
          delegationId: failed.id,
          executionId: crypto.randomUUID(),
          state: "failed",
          result: {
            summary: null,
            changedFiles: ["server/failed.ts"],
            artifactRefs: [],
            errorCode: "worker_process_failed",
            error: "bounded failure",
            collectedAt: 1,
          },
          summaryReturn: null,
          workerResult: null,
        },
      ],
    ]),
    computedAt: now(),
  });

  const byId = new Map(projection.plans.map((entry) => [entry.planId, entry]));
  const evidence = byId.get(available.id)!;
  assert.equal(evidence.summaryStatus, "available");
  assert.equal(evidence.summary?.length, RUNTIME_RESULT_SUMMARY_LIMIT);
  assert.equal(evidence.changedFiles.length, 512);
  assert.equal(evidence.tests.length, 200);
  assert.ok(evidence.tests.every((entry) => entry.length <= 512));
  assert.equal(byId.get(unbound.id)?.summaryStatus, "blocked");
  assert.equal(byId.get(empty.id)?.summaryStatus, "unavailable");
  assert.equal(byId.get(observing.id)?.summaryStatus, "not_generated");
  assert.equal(byId.get(failed.id)?.summaryStatus, "unavailable");
  assert.equal(byId.get(failed.id)?.failureReason, "bounded failure");
  assert.deepEqual(byId.get(failed.id)?.changedFiles, ["server/failed.ts"]);
});

test("round controller store stays isolated per user and preserves pending-only review cancel", async () => {
  const {
    ensureDelegationReviewController,
    getDelegationReviewController,
    recoverAbandonedDelegationReviewControllers,
    transitionDelegationReviewController,
  } = await import("../src/db.js");
  const { defaultRoundBudget } = await import(
    "../src/delegation/roundControllerContract.js"
  );

  const owner = createOwner("review-ctrl-a");
  createOwner("review-ctrl-b");
  const p1 = plan("review-ctrl-a", owner);
  const created = review("review-ctrl-a", owner, [p1.id], 2);
  const confirmed = confirmDelegationReview("review-ctrl-a", created.id)!;

  const ctrl = ensureDelegationReviewController({
    userId: "review-ctrl-a",
    reviewId: confirmed.id,
    budget: defaultRoundBudget(confirmed.maxRounds, confirmed.planIds.length),
  });
  assert.equal(ctrl.state, "idle");
  assert.equal(getDelegationReviewController("review-ctrl-b", confirmed.id), null);

  const advancing = transitionDelegationReviewController({
    userId: "review-ctrl-a",
    reviewId: confirmed.id,
    expectedRevision: ctrl.revision,
    expectedStates: ["idle"],
    nextState: "advancing",
  });
  assert.equal(advancing?.state, "advancing");
  assert.equal(recoverAbandonedDelegationReviewControllers(), 1);
  assert.equal(
    getDelegationReviewController("review-ctrl-a", confirmed.id)?.state,
    "outcome_unknown",
  );
  // Existing review cancel remains pending_confirmation-only.
  assert.equal(cancelDelegationReview("review-ctrl-a", confirmed.id)?.status, "confirmed");
});
