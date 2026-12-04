import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { DelegationQueueExecutionStatus } from "../src/contracts.js";
import type { DelegationReviewWorkerEvidence } from "../src/delegationReviewRoundsContract.js";
import type {
  RoundControllerPorts,
  RoundPlanDispatcher,
} from "../src/delegation/roundControllerContract.js";
import {
  fixtureCapabilityMethods,
  fixtureRuntimeCapabilityEvidence,
} from "./provider-runtime-capability-fixture.js";

const tempBase = await realpath(tmpdir());
const temp = await mkdtemp(path.join(tempBase, "workspace-round-controller-"));
process.env.CODEX_HUB_DATA = temp;

const { createSessionToken } = await import("../src/auth.js");
const {
  cancelDelegationReview,
  confirmDelegationDispatchIntent,
  confirmDelegationReview,
  createUser,
  db,
  ensureDelegationReviewController,
  getDelegationDispatchIntent,
  getDelegationReview,
  getDelegationReviewController,
  insertAgent,
  insertDelegation,
  insertDelegationDispatchIntent,
  insertDelegationReview,
  insertHost,
  insertWorkspace,
  listDelegationRuntimeRuns,
  listDelegations,
  recordHostEvent,
  recoverAbandonedDelegationReviewControllers,
  reserveDelegationRuntimeRun,
  revokeHostRuntimeCapabilityEvidence,
  saveHostRuntimeCapabilityEvidence,
  savePathMapping,
  transitionDelegationReviewController,
  transitionDelegationRuntimeRun,
} = await import("../src/db.js");
const {
  advanceDelegationReviewController,
  aggregateDelegationReviewController,
  cancelDelegationReviewController,
  inspectDelegationReviewController,
} = await import("../src/delegation/roundController.js");
const {
  DelegationRoundControllerError,
  ROUND_AGGREGATION_MAX_BYTES,
  normalizeRoundBudget,
} = await import("../src/delegation/roundControllerContract.js");
const { createDefaultRoundPlanDispatcher } = await import("../src/delegation/roundDispatcher.js");
const {
  publishHostCapabilityInventory,
  registerHostCapabilityEpoch,
  revokeHostCapabilityEpoch,
} = await import("../src/delegation/capabilityPublisher.js");
const { delegationReviewsRouter } = await import("../src/routes/delegationReviews.js");
const { WORKER_ROOT_NAME } = await import("../src/delegationWorkerFiles.js");

test.after(async () => {
  db.close();
  const target = await realpath(temp);
  assert.equal(path.dirname(target), tempBase);
  assert.match(path.basename(target), /^workspace-round-controller-/);
  await rm(target, { recursive: true, force: true });
});

function createOwner(tag: string, branch: string | null = "main") {
  const userId = `u-${tag}`;
  createUser({ id: userId, username: `user-${tag}`, passwordHash: "fixture", role: "member" });
  const agent = insertAgent(userId, `agent-${tag}`, `Agent ${tag}`, crypto.randomUUID());
  const host = insertHost(userId, `host-${tag}`, { name: `Host ${tag}`, kind: "local" });
  const workspace = insertWorkspace({
    id: `ws-${tag}`, userId, projectId: null, hostId: host.id,
    cwd: temp, branch, kind: "checkout", parentWorkspaceId: null,
  });
  savePathMapping({
    userId, hostId: host.id, workspaceId: workspace.id, localRoot: temp, hostRoot: temp,
    state: "verified", platform: process.platform === "win32" ? "win32" : "posix",
    caseSensitivity: process.platform === "win32" ? "insensitive" : "sensitive",
    homePath: tempBase, verifiedAt: Date.now(), errorCode: null, error: null,
  });
  return { userId, agent, host, workspace };
}

type Owner = ReturnType<typeof createOwner>;

function makePlan(
  owner: Owner,
  opts: {
    dependsOn?: string[];
    sourceHostId?: string | null;
    sourceSessionId?: string | null;
    permission?: "readonly" | "workspace" | "full";
    taskPrompt?: string;
    confirmIntent?: boolean;
  } = {},
) {
  const id = crypto.randomUUID();
  const plan = insertDelegation({
    id,
    userId: owner.userId,
    sourceAgentId: owner.agent.id,
    sourceAgentName: owner.agent.name,
    sourceHostId: opts.sourceHostId === undefined ? owner.host.id : opts.sourceHostId,
    sourceSessionId:
      opts.sourceSessionId === undefined ? `session-${owner.userId}` : opts.sourceSessionId,
    targetProviderId: "codex",
    targetHostId: owner.host.id,
    targetWorkspaceId: owner.workspace.id,
    targetWorkspaceRoot: temp,
    taskPrompt: opts.taskPrompt ?? `Execute task for ${id}`,
    permission: opts.permission ?? "workspace",
    acceptanceCommands: [],
    dependsOn: opts.dependsOn ?? [],
    status: "planned",
    timeoutSeconds: 3600,
    expiresAt: Date.now() + 3_600_000,
    canceledAt: null,
    executionMode: "preview_only",
    worktreeCreation: false,
  });
  if (opts.confirmIntent) {
    insertDelegationDispatchIntent({
      delegationId: plan.id, userId: owner.userId, status: "queued_for_confirmation", blockers: [],
    });
    confirmDelegationDispatchIntent(owner.userId, plan.id);
  }
  return plan;
}

function makeReview(owner: Owner, planIds: string[], maxRounds = 3, confirmed = true) {
  const created = insertDelegationReview({
    id: crypto.randomUUID(), userId: owner.userId, aggregationAgentId: owner.agent.id,
    aggregationAgentName: owner.agent.name, maxRounds, planIds,
  });
  return confirmed ? confirmDelegationReview(owner.userId, created.id)! : created;
}

function fakeDispatcher() {
  const dispatchedIds: string[] = [];
  const canceledIds: string[] = [];
  const failCancelFor = new Set<string>();
  const dispatcher: RoundPlanDispatcher = {
    async dispatchPlan({ plan }) {
      dispatchedIds.push(plan.id);
      return { ok: true, planId: plan.id, executionId: `exec-${plan.id}`, state: "running" };
    },
    async cancelExecution({ planId, executionId }) {
      canceledIds.push(executionId);
      if (failCancelFor.has(executionId)) {
        return {
          planId,
          executionId,
          state: "outcome_unknown",
          confirmed: false,
          errorCode: "cancel_outcome_unknown",
          error: "provider did not confirm cancel",
        };
      }
      return { planId, executionId, state: "canceled", confirmed: true, errorCode: null, error: null };
    },
  };
  return { dispatcher, dispatchedIds, canceledIds, failCancelFor };
}

function succeededWorker(
  planId: string,
  summary: string,
  opts: { tokensUsed?: number | null; executionId?: string } = {},
): DelegationReviewWorkerEvidence {
  return {
    delegationId: planId,
    executionId: opts.executionId ?? `exec-${planId}`,
    state: "succeeded",
    result: {
      summary, changedFiles: ["server/src/a.ts"], artifactRefs: [],
      errorCode: null, error: null, collectedAt: Date.now(),
    },
    summaryReturn: null,
    workerResult: {
      version: "worker-result-v1", status: "succeeded", changedFiles: ["server/src/a.ts"],
      commands: ["npm test"], tests: ["round-controller.test.ts passed"],
      failureReason: null, tokensUsed: opts.tokensUsed ?? 1200, summary,
    },
  };
}

function runningWorker(planId: string): DelegationReviewWorkerEvidence {
  return {
    delegationId: planId, executionId: `exec-${planId}`, state: "running",
    result: null, summaryReturn: null, workerResult: null,
  };
}

function adv(
  owner: Owner,
  review: ReturnType<typeof makeReview>,
  opts: {
    confirm?: unknown;
    budget?: unknown;
    statuses?: Map<string, DelegationQueueExecutionStatus>;
    workers?: Map<string, DelegationReviewWorkerEvidence>;
    ports?: RoundControllerPorts;
  } = {},
) {
  return advanceDelegationReviewController({
    userId: owner.userId,
    review,
    confirm: "confirm" in opts ? opts.confirm : true,
    budget: opts.budget,
    plans: listDelegations(owner.userId),
    executionStatuses: opts.statuses ?? new Map(),
    workers: opts.workers ?? new Map(),
    ports: opts.ports,
  });
}

test("unconfirmed review, missing confirm:true, and invalid budgets fail closed without writes", async () => {
  const owner = createOwner("confirm-guard");
  const p1 = makePlan(owner);
  const unconfirmed = makeReview(owner, [p1.id], 2, false);
  const fake = fakeDispatcher();

  const inspected = inspectDelegationReviewController({
    userId: owner.userId,
    review: unconfirmed,
    plans: listDelegations(owner.userId),
    executionStatuses: new Map(),
    workers: new Map(),
  });
  assert.equal(inspected.controller.state, "idle");
  assert.equal(getDelegationReviewController(owner.userId, unconfirmed.id), null);

  await assert.rejects(
    adv(owner, unconfirmed, { ports: { dispatcher: fake.dispatcher } }),
    (err: unknown) =>
      err instanceof DelegationRoundControllerError &&
      err.status === 409 &&
      err.code === "review_confirmation_required",
  );

  const confirmed = confirmDelegationReview(owner.userId, unconfirmed.id)!;
  for (const confirm of [undefined, false, "true", 1]) {
    await assert.rejects(
      adv(owner, confirmed, { confirm, ports: { dispatcher: fake.dispatcher } }),
      (err: unknown) =>
        err instanceof DelegationRoundControllerError &&
        err.status === 400 &&
        err.code === "confirmation_required",
    );
  }

  for (const bad of [
    { maxRounds: 3 },
    { maxRounds: 0 },
    { maxDispatches: 21 },
    { maxParallel: 5 },
    { maxTokens: 999 },
    { maxWallMs: 500 },
    { unknownField: 1 },
    "bad",
  ]) {
    assert.throws(
      () => normalizeRoundBudget(2, 1, bad),
      (err: unknown) =>
        err instanceof DelegationRoundControllerError &&
        err.status === 400 &&
        err.code === "validation_failed",
    );
  }
  assert.equal(fake.dispatchedIds.length, 0);
});

test("3-round dependency frontier advances one round at a time and settles to completed", async () => {
  const owner = createOwner("three-rounds");
  const p1a = makePlan(owner);
  const p1b = makePlan(owner);
  const p2 = makePlan(owner, { dependsOn: [p1a.id, p1b.id] });
  const p3 = makePlan(owner, { dependsOn: [p2.id] });
  const review = makeReview(owner, [p1a.id, p1b.id, p2.id, p3.id], 3);
  const fake = fakeDispatcher();
  const statuses = new Map<string, DelegationQueueExecutionStatus>();
  const workers = new Map<string, DelegationReviewWorkerEvidence>();

  const r1 = await adv(owner, review, { statuses, workers, ports: { dispatcher: fake.dispatcher } });
  assert.equal(r1.controller.state, "observing");
  assert.equal(r1.controller.currentRound, 1);
  assert.deepEqual(r1.dispatched.map((e) => e.planId), [p1a.id, p1b.id]);

  // Round 1 still observing -> must NOT dispatch round 2.
  statuses.set(p1a.id, "running");
  statuses.set(p1b.id, "succeeded");
  const mid = await adv(owner, review, { statuses, workers, ports: { dispatcher: fake.dispatcher } });
  assert.equal(mid.controller.state, "observing");
  assert.equal(mid.dispatched.length, 0);

  statuses.set(p1a.id, "succeeded");
  workers.set(p1a.id, succeededWorker(p1a.id, "p1a done"));
  workers.set(p1b.id, succeededWorker(p1b.id, "p1b done"));
  const r2 = await adv(owner, review, { statuses, workers, ports: { dispatcher: fake.dispatcher } });
  assert.equal(r2.controller.currentRound, 2);
  assert.deepEqual(r2.dispatched.map((e) => e.planId), [p2.id]);

  statuses.set(p2.id, "succeeded");
  workers.set(p2.id, succeededWorker(p2.id, "p2 done"));
  const r3 = await adv(owner, review, { statuses, workers, ports: { dispatcher: fake.dispatcher } });
  assert.equal(r3.controller.currentRound, 3);
  assert.deepEqual(r3.dispatched.map((e) => e.planId), [p3.id]);

  statuses.set(p3.id, "succeeded");
  workers.set(p3.id, succeededWorker(p3.id, "p3 done"));
  const done = await adv(owner, review, { statuses, workers, ports: { dispatcher: fake.dispatcher } });
  assert.equal(done.controller.state, "completed");
  assert.equal(done.controller.completedRounds, 3);

  await assert.rejects(
    adv(owner, review, { statuses, workers, ports: { dispatcher: fake.dispatcher } }),
    (err: unknown) =>
      err instanceof DelegationRoundControllerError &&
      err.status === 409 &&
      err.code === "controller_terminal",
  );
  assert.equal(fake.dispatchedIds.length, 4);
});

test("budget limits (rounds, dispatches, parallel, tokens, wallMs) enforce deterministic termination", async () => {
  const owner = createOwner("budget");
  const fake = fakeDispatcher();

  // 1. Round budget exceeded on 4-deep chain with maxRounds=3.
  const c1 = makePlan(owner);
  const c2 = makePlan(owner, { dependsOn: [c1.id] });
  const c3 = makePlan(owner, { dependsOn: [c2.id] });
  const c4 = makePlan(owner, { dependsOn: [c3.id] });
  const chainReview = makeReview(owner, [c1.id, c2.id, c3.id, c4.id], 3);
  const roundOut = await adv(owner, chainReview, {
    statuses: new Map([[c1.id, "succeeded"], [c2.id, "succeeded"], [c3.id, "succeeded"]]),
    ports: { dispatcher: fake.dispatcher },
  });
  assert.equal(roundOut.controller.state, "budget_exhausted");
  assert.equal(roundOut.controller.terminalReasonCode, "budget_rounds_exhausted");
  assert.equal(roundOut.dispatched.length, 0);

  // 2. maxParallel + maxDispatches exhaustion.
  const p1 = makePlan(owner);
  const p2 = makePlan(owner);
  const dispatchReview = makeReview(owner, [p1.id, p2.id], 1);
  const step1 = await adv(owner, dispatchReview, {
    budget: { maxParallel: 1, maxDispatches: 1 },
    ports: { dispatcher: fake.dispatcher },
  });
  assert.equal(step1.dispatched.length, 1);
  const step2 = await adv(owner, dispatchReview, {
    statuses: new Map([[p1.id, "succeeded"]]),
    ports: { dispatcher: fake.dispatcher },
  });
  assert.equal(step2.controller.state, "budget_exhausted");
  assert.equal(step2.controller.terminalReasonCode, "budget_dispatches_exhausted");

  // 3. Token exhaustion stops before dispatching ready plan t2.
  const t1 = makePlan(owner);
  const t2 = makePlan(owner, { dependsOn: [t1.id] });
  const tokenReview = makeReview(owner, [t1.id, t2.id], 2);
  const tokenOut = await adv(owner, tokenReview, {
    budget: { maxTokens: 1_000 },
    statuses: new Map([[t1.id, "succeeded"]]),
    workers: new Map([[t1.id, succeededWorker(t1.id, "big", { tokensUsed: 1_500 })]]),
    ports: { dispatcher: fake.dispatcher },
  });
  assert.equal(tokenOut.controller.state, "budget_exhausted");
  assert.equal(tokenOut.controller.terminalReasonCode, "budget_tokens_exhausted");
  assert.equal(tokenOut.dispatched.length, 0);

  // 4. Wall-clock exhaustion.
  const w1 = makePlan(owner);
  const wallReview = makeReview(owner, [w1.id], 1);
  let clock = 1_000_000;
  await adv(owner, wallReview, {
    budget: { maxWallMs: 5_000 },
    ports: { dispatcher: fake.dispatcher, now: () => clock },
  });
  clock += 6_000;
  const wallOut = await adv(owner, wallReview, {
    statuses: new Map([[w1.id, "running"]]),
    ports: { dispatcher: fake.dispatcher, now: () => clock },
  });
  assert.equal(wallOut.controller.state, "budget_exhausted");
  assert.equal(wallOut.controller.terminalReasonCode, "budget_wall_ms_exhausted");
});

test("default dispatcher blocks unconfirmed intents, invalid/revoked/test-fixture capabilities, readonly, missing branch, and disconnect", async () => {
  const owner = createOwner("dispatcher-guards", null);
  const unconfirmedPlan = makePlan(owner, { confirmIntent: false });
  const confirmedPlan = makePlan(owner, { confirmIntent: true });
  const readonlyPlan = makePlan(owner, { permission: "readonly", confirmIntent: true });
  const now = Date.now();
  const dispatcher = createDefaultRoundPlanDispatcher();

  const noIntent = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: unconfirmedPlan, now });
  assert.equal(noIntent.ok, false);
  assert.equal(noIntent.code, "dispatch_confirmation_required");
  assert.equal(getDelegationDispatchIntent(owner.userId, unconfirmedPlan.id), null);

  const missingCap = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: confirmedPlan, now });
  assert.equal(missingCap.ok, false);
  assert.equal(missingCap.code, "provider_adapter_unverified");

  const testFixtureDispatcher = createDefaultRoundPlanDispatcher({
    readCapabilityEvidence: () =>
      fixtureRuntimeCapabilityEvidence({
        hostId: owner.host.id,
        hostUpdatedAt: owner.host.updatedAt,
        adapterVersion: "fixture-v1",
        observedAt: now,
        source: "test-fixture",
      }),
  });
  const fixtureRejected = await testFixtureDispatcher.dispatchPlan({
    userId: owner.userId,
    reviewId: "r-guard",
    plan: confirmedPlan,
    now,
  });
  assert.equal(fixtureRejected.ok, false);
  assert.equal(fixtureRejected.code, "provider_adapter_unverified");

  saveHostRuntimeCapabilityEvidence(
    owner.userId,
    fixtureRuntimeCapabilityEvidence({
      hostId: owner.host.id,
      hostUpdatedAt: owner.host.updatedAt,
      adapterVersion: "prod-v1",
      observedAt: now,
      methods: fixtureCapabilityMethods({
        events: { presence: "missing", schema: "unknown", outcome: "unsupported" },
      }),
    }),
    now,
  );
  const unsupportedCap = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: confirmedPlan, now });
  assert.equal(unsupportedCap.ok, false);
  assert.equal(unsupportedCap.code, "provider_adapter_unsupported");

  // Active epoch with fresh production inventory reaches workspace branch check (never creates worktree).
  const epoch1 = "epoch-round-1";
  registerHostCapabilityEpoch(owner.userId, owner.host.id, epoch1);
  await publishHostCapabilityInventory({
    userId: owner.userId,
    host: owner.host,
    connectionEpoch: epoch1,
    now: now + 1,
    observation: {
      revision: "provider-runtime-observation-v1",
      protocolVersion: "codex-app-server.v2",
      adapterId: "codex-native-structured",
      adapterVersion: "prod-v1",
      inventoryRevision: "codex-native-structured.v1",
      methods: fixtureCapabilityMethods(),
      observedAt: now + 1,
    },
  });
  const noBranch = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: confirmedPlan, now: now + 1 });
  assert.equal(noBranch.ok, false);
  assert.equal(noBranch.code, "worktree_identity_missing");

  // Superseded or revoked connectionEpoch fails closed via getValidHostCapabilityEvidence.
  registerHostCapabilityEpoch(owner.userId, owner.host.id, "epoch-round-2");
  const staleEpoch = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: confirmedPlan, now: now + 2 });
  assert.equal(staleEpoch.ok, false);
  assert.equal(staleEpoch.code, "provider_adapter_unverified");

  revokeHostCapabilityEpoch(owner.userId, owner.host.id, "epoch-round-2", now + 2);
  revokeHostRuntimeCapabilityEvidence(owner.userId, owner.host.id, now + 2);
  const revokedCap = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: confirmedPlan, now: now + 3 });
  assert.equal(revokedCap.ok, false);
  assert.equal(revokedCap.code, "provider_adapter_unverified");

  const readonlyRes = await dispatcher.dispatchPlan({ userId: owner.userId, reviewId: "r-guard", plan: readonlyPlan, now: now + 3 });
  assert.equal(readonlyRes.ok, false);
  assert.equal(readonlyRes.code, "dispatch_blocked");

  recordHostEvent({
    userId: owner.userId,
    hostId: owner.host.id,
    status: "offline",
    previousStatus: "online",
    errorKind: "unreachable",
    error: "connection dropped",
  });
  const dcResult = await adv(owner, makeReview(owner, [confirmedPlan.id], 1));
  assert.equal(dcResult.controller.state, "disconnected");
  assert.equal(dcResult.controller.terminalReasonCode, "host_disconnected");
  assert.equal(listDelegationRuntimeRuns(owner.userId).length, 0);
});

test("cancel, unconfirmed cancel -> outcome_unknown, CAS locking, and startup recovery", async () => {
  const owner = createOwner("cancel-recover");
  const fake = fakeDispatcher();

  const p1 = makePlan(owner);
  const r1 = makeReview(owner, [p1.id], 1);
  await adv(owner, r1, { ports: { dispatcher: fake.dispatcher } });
  const canceled = await cancelDelegationReviewController({
    userId: owner.userId,
    review: r1,
    plans: listDelegations(owner.userId),
    executionStatuses: new Map([[p1.id, "running"]]),
    workers: new Map([[p1.id, runningWorker(p1.id)]]),
    ports: { dispatcher: fake.dispatcher },
  });
  assert.equal(canceled.controller.state, "canceled");
  assert.deepEqual(fake.canceledIds, [`exec-${p1.id}`]);
  assert.equal(getDelegationReview(owner.userId, r1.id)?.status, "confirmed");
  assert.equal(cancelDelegationReview(owner.userId, r1.id)?.status, "confirmed");

  const p2 = makePlan(owner);
  const r2 = makeReview(owner, [p2.id], 1);
  fake.failCancelFor.add(`exec-${p2.id}`);
  await adv(owner, r2, { ports: { dispatcher: fake.dispatcher } });
  const unknownCancel = await cancelDelegationReviewController({
    userId: owner.userId,
    review: r2,
    plans: listDelegations(owner.userId),
    executionStatuses: new Map([[p2.id, "running"]]),
    workers: new Map([[p2.id, runningWorker(p2.id)]]),
    ports: { dispatcher: fake.dispatcher },
  });
  assert.equal(unknownCancel.controller.state, "outcome_unknown");
  assert.equal(unknownCancel.controller.terminalReasonCode, "cancel_outcome_unknown");

  const p3 = makePlan(owner);
  const r3 = makeReview(owner, [p3.id], 1);
  const created = ensureDelegationReviewController({
    userId: owner.userId,
    reviewId: r3.id,
    budget: normalizeRoundBudget(1, 1),
  });
  assert.ok(
    transitionDelegationReviewController({
      userId: owner.userId,
      reviewId: r3.id,
      expectedRevision: created.revision,
      expectedStates: ["idle"],
      nextState: "observing",
    }),
  );
  assert.equal(
    transitionDelegationReviewController({
      userId: owner.userId,
      reviewId: r3.id,
      expectedRevision: created.revision,
      expectedStates: ["observing"],
      nextState: "completed",
    }),
    null,
  );
  assert.equal(recoverAbandonedDelegationReviewControllers(), 1);
  assert.equal(getDelegationReviewController(owner.userId, r3.id)?.state, "outcome_unknown");

  // Unconfirmed cancel_requested without nativeRunId must settle controller to outcome_unknown.
  const now = Date.now();
  const evidence = fixtureRuntimeCapabilityEvidence({
    hostId: owner.host.id, hostUpdatedAt: owner.host.updatedAt, adapterVersion: "prod-v1", observedAt: now,
  });
  saveHostRuntimeCapabilityEvidence(owner.userId, evidence, now);
  const pNoId = makePlan(owner, { confirmIntent: true });
  const rNoId = makeReview(owner, [pNoId.id], 1);
  const reserved = reserveDelegationRuntimeRun({
    executionId: crypto.randomUUID(), userId: owner.userId, delegationId: pNoId.id,
    providerId: "codex", hostId: owner.host.id, workspaceId: owner.workspace.id,
    adapterVersion: evidence.adapterVersion, capabilityEvidence: evidence, now,
  })!;
  const disp = transitionDelegationRuntimeRun({
    userId: owner.userId, executionId: reserved.executionId, expectedRevision: reserved.revision,
    expectedStates: ["queued"], nextState: "dispatching", now,
  })!;
  transitionDelegationRuntimeRun({
    userId: owner.userId, executionId: disp.executionId, expectedRevision: disp.revision,
    expectedStates: ["dispatching"], nextState: "cancel_requested", now,
  });
  const noIdCancel = await cancelDelegationReviewController({
    userId: owner.userId, review: rNoId, plans: listDelegations(owner.userId),
    executionStatuses: new Map([[pNoId.id, "cancel_requested"]]), workers: new Map(),
  });
  assert.equal(noIdCancel.canceledExecutions[0]?.confirmed, false);
  assert.equal(noIdCancel.controller.state, "outcome_unknown");
  assert.equal(noIdCancel.controller.terminalReasonCode, "cancel_outcome_unknown");

  // Mid-batch dispatchPlan throw must settle outcome_unknown (never stick in advancing) and keep prior dispatches.
  const t1 = makePlan(owner);
  const t2 = makePlan(owner);
  const rThrow = makeReview(owner, [t1.id, t2.id], 1);
  const throwRes = await adv(owner, rThrow, {
    ports: {
      dispatcher: {
        async dispatchPlan({ plan }) {
          if (plan.id === t1.id) return { ok: true, planId: t1.id, executionId: `exec-${t1.id}`, state: "running" };
          throw new Error("boom Bearer supersecret999 at /home/alice/private.key");
        },
        async cancelExecution({ planId, executionId }) {
          return { planId, executionId, state: "canceled", confirmed: true, errorCode: null, error: null };
        },
      },
    },
  });
  assert.equal(throwRes.controller.state, "outcome_unknown");
  assert.equal(throwRes.controller.terminalReasonCode, "dispatch_outcome_unknown");
  assert.equal(throwRes.controller.dispatchesUsed, 1);
  assert.deepEqual(throwRes.controller.activeExecutionIds, [`exec-${t1.id}`]);
  assert.equal(throwRes.controller.terminalReason?.includes("supersecret999"), false);
  assert.equal(throwRes.controller.terminalReason?.includes("/home/alice"), false);
});

test("aggregation enforces session isolation, redaction, <=8KiB bound, never reads stdout/stderr, and idempotent reinjection", async () => {
  const owner = createOwner("agg");
  const pAuth = makePlan(owner, { sourceHostId: owner.host.id, sourceSessionId: "sess-main" });
  const pCross = makePlan(owner, { sourceHostId: owner.host.id, sourceSessionId: "sess-other" });
  const pUnbound = makePlan(owner, { sourceHostId: null, sourceSessionId: null });
  const pFailed = makePlan(owner, { sourceHostId: owner.host.id, sourceSessionId: "sess-main" });

  const execId = crypto.randomUUID();
  const dir = path.join(temp, WORKER_ROOT_NAME, owner.userId, pAuth.id, execId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "stdout.log"), "CANARY_RAW_STDOUT_MUST_NOT_LEAK\n");
  await writeFile(path.join(dir, "stderr.log"), "CANARY_RAW_STDERR_MUST_NOT_LEAK\n");
  await writeFile(path.join(dir, "worker-stdout.log"), "CANARY_WORKER_STDOUT_MUST_NOT_LEAK\n");
  await writeFile(path.join(dir, "worker-stderr.log"), "CANARY_WORKER_STDERR_MUST_NOT_LEAK\n");

  const mixedReview = makeReview(owner, [pAuth.id, pCross.id, pUnbound.id, pFailed.id], 1);
  let reinjectCalls = 0;
  const countInject = (mode: "start" | "queue", turnId: string) => async () => {
    reinjectCalls += 1;
    return { mode, turnId };
  };
  const mixedAgg = await aggregateDelegationReviewController({
    userId: owner.userId, review: mixedReview, reinject: true, plans: listDelegations(owner.userId),
    executionStatuses: new Map([
      [pAuth.id, "succeeded"], [pCross.id, "succeeded"], [pUnbound.id, "succeeded"], [pFailed.id, "failed"],
    ]),
    workers: new Map([
      [pAuth.id, succeededWorker(
        pAuth.id,
        "Patched Bearer supersecret123 sk-proj-abcdefghijklmnop1234 at C:\\Users\\alice\\repo\\secret.ts and /home/alice/private.key",
        { executionId: execId },
      )],
      [pCross.id, succeededWorker(pCross.id, "CROSS_SESSION_SECRET_SUMMARY")],
      [pUnbound.id, succeededWorker(pUnbound.id, "UNBOUND_SECRET_SUMMARY")],
      [pFailed.id, {
        delegationId: pFailed.id, executionId: `exec-${pFailed.id}`, state: "failed",
        result: { summary: null, changedFiles: [], artifactRefs: [], errorCode: "boom", error: "failed", collectedAt: Date.now() },
        summaryReturn: null, workerResult: null,
      }],
    ]),
    ports: { injectSummary: countInject("start", "turn-1") },
  });
  assert.equal(mixedAgg.aggregation.status, "partial_blocked");
  assert.deepEqual(mixedAgg.aggregation.includedPlanIds, [pAuth.id]);
  assert.deepEqual(mixedAgg.aggregation.incompletePlanIds, [pCross.id, pUnbound.id, pFailed.id]);
  assert.equal(mixedAgg.aggregation.incompleteReasons[pCross.id], "cross_session_blocked");
  assert.equal(mixedAgg.aggregation.incompleteReasons[pUnbound.id], "source_session_unbound");
  for (const forbidden of [
    "CROSS_SESSION_SECRET_SUMMARY", "UNBOUND_SECRET_SUMMARY", "CANARY_RAW_STDOUT",
    "CANARY_RAW_STDERR", "CANARY_WORKER_STDOUT", "CANARY_WORKER_STDERR",
    "supersecret123", "sk-proj-", "C:\\Users\\alice", "/home/alice/private.key",
  ]) {
    assert.equal(mixedAgg.aggregation.summaryText.includes(forbidden), false, `must not contain ${forbidden}`);
  }
  assert.equal(mixedAgg.aggregation.reinjection.status, "blocked");
  assert.equal(reinjectCalls, 0);

  const ok1 = makePlan(owner, { sourceHostId: owner.host.id, sourceSessionId: "sess-clean" });
  const ok2 = makePlan(owner, { sourceHostId: owner.host.id, sourceSessionId: "sess-clean" });
  const cleanReview = makeReview(owner, [ok1.id, ok2.id], 1);
  const hugeWorkers = new Map([
    [ok1.id, succeededWorker(ok1.id, "A".repeat(6_000))],
    [ok2.id, succeededWorker(ok2.id, "B".repeat(6_000))],
  ]);
  const cleanStatuses = new Map<string, DelegationQueueExecutionStatus>([[ok1.id, "succeeded"], [ok2.id, "succeeded"]]);
  const runCleanAgg = (turnId: string) =>
    aggregateDelegationReviewController({
      userId: owner.userId, review: cleanReview, reinject: true, plans: listDelegations(owner.userId),
      executionStatuses: cleanStatuses, workers: hugeWorkers,
      ports: { injectSummary: countInject("queue", turnId) },
    });

  const firstAgg = await runCleanAgg("turn-42");
  assert.equal(firstAgg.aggregation.status, "complete");
  assert.equal(firstAgg.aggregation.truncated, true);
  assert.ok(firstAgg.aggregation.boundedBytes <= ROUND_AGGREGATION_MAX_BYTES);
  assert.equal(firstAgg.aggregation.reinjection.status, "injected");
  assert.equal(reinjectCalls, 1);

  assert.equal((await runCleanAgg("turn-99")).aggregation.reinjection.status, "duplicate");
  assert.equal(reinjectCalls, 1);

  // Transport failure during reinjection settles outcome_unknown and never replays.
  const dropPlan = makePlan(owner, { sourceHostId: owner.host.id, sourceSessionId: "sess-drop" });
  const dropReview = makeReview(owner, [dropPlan.id], 1);
  let dropAttempts = 0;
  const runDrop = () =>
    aggregateDelegationReviewController({
      userId: owner.userId, review: dropReview, reinject: true, plans: listDelegations(owner.userId),
      executionStatuses: new Map([[dropPlan.id, "succeeded"]]),
      workers: new Map([[dropPlan.id, succeededWorker(dropPlan.id, "ok summary")]]),
      ports: { injectSummary: async () => { dropAttempts += 1; throw new Error("transport closed mid-flight"); } },
    });
  assert.equal((await runDrop()).aggregation.reinjection.status, "outcome_unknown");
  assert.equal((await runDrop()).aggregation.reinjection.status, "outcome_unknown");
  assert.equal(dropAttempts, 1);
});

test("HTTP routes preserve legacy defaults and expose controller endpoints", async () => {
  const owner = createOwner("http-routes");
  const p1 = makePlan(owner);
  const sessionToken = createSessionToken(owner.userId);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { cookies: Record<string, string> }).cookies = { ch_session: sessionToken };
    next();
  });
  app.use("/api/delegation-reviews", delegationReviewsRouter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reqJson = async (method: string, suffix: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}/api/delegation-reviews${suffix}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  try {
    const created = await reqJson("POST", "", { planIds: [p1.id], maxRounds: 2 });
    assert.equal(created.status, 201);
    const review = created.body.review as Record<string, unknown>;
    const reviewId = String(review.id);
    assert.deepEqual(review.rounds, { limit: 2, completed: 0, execution: "blocked" });
    assert.equal((review.aggregation as Record<string, unknown>).summaryStatus, "not_generated");
    assert.equal("controller" in review, false);

    const getCtrl = await reqJson("GET", `/${reviewId}/controller`);
    assert.equal(getCtrl.status, 200);
    assert.equal((getCtrl.body.controller as { state: string }).state, "idle");
    assert.equal(getDelegationReviewController(owner.userId, reviewId), null);

    assert.equal((await reqJson("POST", `/${reviewId}/confirm`)).status, 200);
    assert.equal((await reqJson("POST", `/${reviewId}/controller/advance`, {})).status, 400);

    const advRes = await reqJson("POST", `/${reviewId}/controller/advance`, { confirm: true });
    assert.equal(advRes.status, 200);
    assert.equal((advRes.body.controller as { state: string }).state, "blocked");
    assert.equal(
      (advRes.body.controller as { terminalReasonCode: string }).terminalReasonCode,
      "dispatch_confirmation_required",
    );
    assert.equal((advRes.body.dispatched as unknown[]).length, 0);

    const aggRes = await reqJson("POST", `/${reviewId}/controller/aggregate`, { reinject: false });
    assert.equal(aggRes.status, 200);
    assert.equal((aggRes.body.aggregation as { status: string }).status, "blocked");
    assert.equal(
      ((aggRes.body.review as { aggregation: { summaryStatus: string } }).aggregation).summaryStatus,
      "blocked",
    );

    const p2 = makePlan(owner);
    const created2 = await reqJson("POST", "", { planIds: [p2.id], maxRounds: 1 });
    const id2 = String((created2.body.review as { id: string }).id);
    await reqJson("POST", `/${id2}/confirm`);
    const cancelRes = await reqJson("POST", `/${id2}/controller/cancel`);
    assert.equal(cancelRes.status, 200);
    assert.equal((cancelRes.body.controller as { state: string }).state, "canceled");
    assert.equal((cancelRes.body.review as { status: string }).status, "confirmed");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
