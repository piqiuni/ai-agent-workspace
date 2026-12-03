import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "../src/i18n/dialogCatalogs";
import {
  canConfirmDelegationIntents,
  canPrepareDelegationIntents,
  delegationScheduleView,
} from "../src/lib/delegationReview";

import {
  api,
  ApiError,
  configureHubClient,
  createHubClient,
  type DelegationDispatchIntent,
  type DelegationApplyPreflight,
  type DelegationExecution,
  type DelegationPlanRecord,
  type DelegationQueueEntry,
  type DelegationReview,
  type Host,
  type Workspace,
} from "../src/lib/api";
import {
  dependencyLabel,
  describeDelegationDispatchIntent,
  describeDelegationReview,
  describeDelegationReviewRounds,
  describeDelegationReviewSummary,
  dispatchCheckTone,
  receiptCommitLabel,
} from "../src/lib/delegationReview";
import { describeDelegationRuntimeReadiness } from "../src/lib/delegationRuntimeReadiness";
import { translate } from "../src/i18n/store";

Object.assign(globalThis, { React });
const { DelegationApplyPreflightPanel } = await import(
  "../src/components/DelegationApplyPreflightPanel"
);
const { DelegationRoundsSection } = await import(
  "../src/components/DelegationRoundsSection"
);

const host: Host = {
  id: "host-1",
  name: "Dev box",
  kind: "local",
  status: "online",
  enabled: true,
  lastSeenAt: null,
  error: null,
  serverVersion: null,
};

const workspace: Workspace = {
  id: "workspace-1",
  projectId: null,
  hostId: "host-1",
  cwd: "/srv/repo",
  branch: "main",
  kind: "checkout",
  parentWorkspaceId: null,
  verification: null,
};

const plan: DelegationPlanRecord = {
  id: "delegation-1",
  sourceAgentId: "agent-1",
  sourceAgentName: "Planner agent",
  targetProviderId: "codex",
  targetHostId: "host-1",
  targetWorkspaceId: "workspace-1",
  targetWorkspaceRoot: "/srv/repo",
  taskPrompt: "Run the focused regression suite",
  permission: "workspace",
  acceptanceProfiles: [],
  acceptanceExecution: "blocked",
  acceptanceCommands: ["npm test", "npm run lint"],
  dependsOn: [],
  status: "planned",
  timeoutSeconds: 3600,
  expiresAt: 1_700_000_000_000,
  canceledAt: null,
  createdAt: 1_600_000_000_000,
  updatedAt: 1_600_000_000_000,
  executionMode: "preview_only",
  worktreeCreation: false,
  execution: null,
};

const execution: DelegationExecution = {
  delegationId: "delegation-1",
  executor: "fixture",
  status: "completed_with_diff",
  permission: "workspace",
  operationTokenExpiresAt: 1_600_000_100_000,
  receipt: {
    baseBranch: "main",
    baseCommit: "0123456789abcdef0123456789abcdef01234567",
    branch: "aiaw/delegation-delegati-01234567",
    worktreePath: "/data/delegation-worktrees/delegation-1",
    patch: "diff --git a/.ai-agent-workspace/delegation-delegati.md",
    patchTruncated: false,
    stat: "1 file changed, 3 insertions(+)",
    changedFiles: ["A\t.ai-agent-workspace/delegation-delegati.md"],
    createdAt: 1_600_000_050_000,
  },
  errorCode: null,
  error: null,
  cleanup: {
    status: "cleaned",
    requestedAt: 1_600_000_060_000,
    completedAt: 1_600_000_070_000,
    worktreeRemoved: true,
    branchRemoved: true,
    error: null,
  },
  startedAt: 1_600_000_000_000,
  endedAt: 1_600_000_050_000,
  createdAt: 1_600_000_000_000,
  updatedAt: 1_600_000_070_000,
};

test("runtime readiness accepts the native adapter descriptor version", () => {
  const readiness = describeDelegationRuntimeReadiness(plan, {
    executionId: "execution-1",
    delegationId: plan.id,
    providerId: "codex",
    hostId: host.id,
    workspaceId: workspace.id,
    state: "succeeded",
    revision: 3,
    cancelEpoch: 0,
    nativeRunId: "native-1",
    adapterVersion: "1",
    result: null,
    errorCode: null,
    error: null,
    startedAt: 1,
    endedAt: 2,
    createdAt: 1,
    updatedAt: 2,
  }, host);
  assert.equal(readiness.state, "contract_only");
  assert.equal(readiness.adapterVersion, "1");
});

const queueEntry: DelegationQueueEntry = {
  delegationId: "delegation-1",
  dependsOn: ["plan-base-0123456789", "plan-ready-abcdef"],
  blockedByDependencies: ["plan-base-0123456789"],
  queueState: "blocked_by_dependencies",
  planStatus: "planned",
  executionStatus: null,
  expiresAt: 1_700_000_000_000,
};

const intent: DelegationDispatchIntent = {
  delegationId: "delegation-1",
  revision: "delegation-dispatch-intent-v1",
  status: "queued_for_confirmation",
  currentState: "queued_for_confirmation",
  requiresHumanConfirmation: true,
  dispatchAuthority: "none",
  automaticDispatch: false,
  automaticReplay: false,
  blockers: [],
  recordedBlockers: [],
  unknownChecks: [],
  checks: [
    { id: "plan_status", state: "pass", detail: null },
    { id: "permission_writable", state: "pass", detail: null },
  ],
  confirmedAt: null,
  canceledAt: null,
  evaluatedAt: 1_600_000_100_000,
  createdAt: 1_600_000_090_000,
  updatedAt: 1_600_000_090_000,
};

const review: DelegationReview = {
  id: "review-1",
  status: "confirmed",
  planIds: ["delegation-1", "plan-base-0123456789"],
  rounds: {
    limit: 3,
    completed: 1,
    current: 2,
    items: [
      {
        index: 1,
        status: "complete",
        planIds: ["delegation-1"],
        blockedBy: [],
      },
      {
        index: 2,
        status: "blocked",
        planIds: ["plan-base-0123456789"],
        blockedBy: ["dependency plan-base-0123456789 is observing"],
      },
      {
        index: 3,
        status: "observing",
        planIds: ["plan-ready-abcdef"],
        blockedBy: [],
      },
    ],
  },
  aggregation: {
    mode: "main-agent",
    agentId: "agent-1",
    agentName: "Planner agent",
    summaryStatus: "available",
  },
  summary: {
    status: "available",
    text: "The review observed two plans and left one frontier waiting.",
    changedFiles: ["web/src/views/DelegationReviewDialog.tsx"],
    tests: ["unit: 12 passed", "web: 3 passed"],
    failureReason: null,
  },
  confirmation: {
    required: true,
    state: "confirmed",
    confirmedAt: 1_600_000_100_000,
    canceledAt: null,
  },
  createdAt: 1_600_000_000_000,
  updatedAt: 1_600_000_100_000,
};

const projectedReview: DelegationReview = {
  ...review,
  roundProjection: {
    computedAt: 1_600_000_100_000,
    state: "round_ready",
    rounds: [
      {
        index: 2,
        status: "blocked",
        planIds: ["plan-base-0123456789"],
        blockedBy: [
          { planId: "plan-base-0123456789", reason: "dependency_failed" },
        ],
      },
    ],
    plans: [
      {
        planId: "plan-base-0123456789",
        roundIndex: 2,
        status: "blocked",
        executionStatus: null,
        summaryStatus: "blocked",
        summary: null,
        changedFiles: [],
        tests: [],
        failureReason: "dependency execution failed",
        blockedBy: {
          planId: "plan-base-0123456789",
          reason: "dependency_failed",
        },
      },
    ],
  },
};

test("review projects plan, receipt and cleanup labels without write authority", () => {
  const review = describeDelegationReview(plan, execution, [host], [workspace]);
  assert.equal(review.readOnly, true);
  assert.equal(review.plan.permission, "workspace");
  assert.equal(review.plan.hostLabel, "Dev box (local, online)");
  assert.equal(review.plan.workspaceLabel, "/srv/repo [main]");
  assert.equal(review.plan.acceptanceCommands.length, 2);
  assert.equal(review.execution.status, "completed_with_diff");
  assert.equal(review.execution.executor, "fixture");
  assert.equal(review.receipt?.baseBranch, "main");
  assert.equal(receiptCommitLabel(review.receipt), "0123456789ab");
  assert.equal(review.receipt?.changedFiles.length, 1);
  assert.equal(review.cleanup?.status, "cleaned");
  assert.equal(review.cleanup?.worktreeRemoved, true);
});

test("queue projection keeps stable dependency IDs and reports blocked state", () => {
  const review = describeDelegationReview(
    plan,
    execution,
    [host],
    [workspace],
    queueEntry,
  );
  assert.equal(review.readOnly, true);
  assert.equal(review.queue.available, true);
  assert.equal(review.queue.queueState, "blocked_by_dependencies");
  assert.deepEqual(review.queue.dependsOn, queueEntry.dependsOn);
  assert.deepEqual(review.queue.blockedByDependencies, queueEntry.blockedByDependencies);
  assert.equal(review.queue.planStatus, "planned");
  assert.equal(review.queue.executionStatus, null);
  assert.equal(dependencyLabel(queueEntry.dependsOn), "plan-bas, plan-rea");
});

test("missing queue entry is explicit unknown and does not block plan fields", () => {
  const dependent = { ...plan, dependsOn: ["plan-base-0123456789"] };
  const review = describeDelegationReview(dependent, null, [host], [workspace]);
  assert.equal(review.queue.available, false);
  assert.equal(review.queue.queueState, "unknown");
  assert.deepEqual(review.queue.dependsOn, ["plan-base-0123456789"]);
  assert.deepEqual(review.queue.blockedByDependencies, []);
  assert.equal(review.queue.executionStatus, null);
  assert.equal(dependencyLabel(review.queue.blockedByDependencies), "none");
  assert.equal(review.plan.hostLabel, "Dev box (local, online)");
});

test("failed execution keeps its error and omits a receipt", () => {
  const failed: DelegationExecution = {
    ...execution,
    status: "failed",
    receipt: null,
    errorCode: "operation_outcome_unknown",
    error: "Gateway restarted before the run settled",
    cleanup: {
      status: "not_requested",
      requestedAt: null,
      completedAt: null,
      worktreeRemoved: false,
      branchRemoved: false,
      error: null,
    },
  };
  const review = describeDelegationReview(plan, failed, [host], [workspace]);
  assert.equal(review.receipt, null);
  assert.equal(review.execution.errorCode, "operation_outcome_unknown");
  assert.equal(review.cleanup?.status, "not_requested");
});

test("missing Host and Workspace labels fall back to stored IDs", () => {
  const review = describeDelegationReview(plan, null, [], []);
  assert.equal(review.plan.hostLabel, "host-1");
  assert.equal(review.plan.workspaceLabel, "workspace-1");
  assert.equal(review.execution.status, null);
  assert.equal(review.receipt, null);
  assert.equal(review.cleanup, null);
});

test("runtime readiness stays contract-only and never grants execution authority", () => {
  const readiness = describeDelegationRuntimeReadiness(plan, null, host);
  assert.equal(readiness.state, "contract_only");
  assert.equal(readiness.adapterContract, "native-structured-v1");
  assert.equal(readiness.providerEventStream, "unverified");
  assert.equal(readiness.syntheticFixture, "not_production");
  assert.equal(readiness.automaticDispatch, false);
  assert.equal(readiness.executionAuthority, "none");
  assert.match(readiness.reason, /real Provider native event stream is not verified/);
});

test("runtime readiness blocks unsupported Provider and disabled Host", () => {
  const unsupported = describeDelegationRuntimeReadiness({ ...plan, targetProviderId: "agy" }, null, host);
  assert.equal(unsupported.state, "blocked");
  assert.equal(unsupported.adapterContract, "unsupported");
  const disabled = describeDelegationRuntimeReadiness(
    plan,
    null,
    { ...host, enabled: false, status: "disabled" },
  );
  assert.equal(disabled.state, "blocked");
  assert.match(disabled.reason, /disabled/);
});

test("HubClient reads the execution receipt through the read-only route", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ execution }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }),
  );
  const result = await api.delegationExecution("delegation-1");
  assert.deepEqual(calls, ["/api/delegations/delegation-1/execution"]);
  assert.equal(result.execution.receipt?.baseCommit, execution.receipt?.baseCommit);
  assert.equal(result.execution.cleanup.status, "cleaned");
  assert.equal(result.execution.permission, "workspace");
  configureHubClient(createHubClient());
});

test("HubClient reads the latest runtime summary through the read-only route", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url) => {
        calls.push(String(url));
        return new Response(
          JSON.stringify({
            execution: {
              executionId: "runtime-1",
              delegationId: "delegation-1",
              providerId: "codex",
              hostId: "host-1",
              workspaceId: "workspace-1",
              state: "succeeded",
              revision: 4,
              cancelEpoch: 0,
              nativeRunId: "native-1",
              adapterVersion: "codex-native-v1",
              result: {
                summary: "completed",
                changedFiles: [],
                artifactRefs: [],
                errorCode: null,
                error: null,
                collectedAt: 1_600_000_010_000,
              },
              errorCode: null,
              error: null,
              startedAt: 1_600_000_000_000,
              endedAt: 1_600_000_010_000,
              createdAt: 1_600_000_000_000,
              updatedAt: 1_600_000_010_000,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    }),
  );
  const result = await api.delegationRuntime("delegation-1");
  assert.deepEqual(calls, ["/api/delegations/delegation-1/runtime"]);
  assert.equal(result.execution?.state, "succeeded");
  assert.equal(result.execution?.result?.summary, "completed");
  configureHubClient(createHubClient());
});

test("HubClient reads apply preflight through a single read-only GET", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url, init) => {
        calls.push(`${(init?.method ?? "GET").toUpperCase()} ${String(url)}`);
        return new Response(
          JSON.stringify({
            preflight: {
              delegationId: "delegation-1",
              revision: "delegation-apply-preflight-v1",
              applyMode: "manual_confirmation_only",
              executionAuthority: "none",
              requiresHumanConfirmation: true,
              state: "blocked",
              blockers: ["source_clean"],
              checks: [{ id: "source_clean", state: "fail", detail: "dirty" }],
              source: null,
              execution: null,
              evaluatedAt: 1_600_000_000_000,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    }),
  );
  const result = await api.delegationApplyPreflight("delegation-1");
  assert.deepEqual(calls, [
    "GET /api/delegations/delegation-1/apply-preflight",
  ]);
  assert.equal(result.preflight.executionAuthority, "none");
  assert.equal(result.preflight.requiresHumanConfirmation, true);
  configureHubClient(createHubClient());
});

test("HubClient reads the read-only queue projection", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url) => {
        calls.push(String(url));
        return new Response(
          JSON.stringify({
            queue: {
              computedAt: 1_600_000_000_000,
              entries: [queueEntry],
              counts: {
                blocked_by_dependencies: 1,
                ready: 0,
                active: 0,
                terminal: 0,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    }),
  );
  const result = await api.delegationQueue();
  assert.deepEqual(calls, ["/api/delegations/queue"]);
  assert.equal(result.queue.entries[0]?.queueState, "blocked_by_dependencies");
  assert.equal(result.queue.counts.blocked_by_dependencies, 1);
  configureHubClient(createHubClient());
});

test("absent dispatch intent allows only creation", () => {
  const view = describeDelegationDispatchIntent(null);
  assert.equal(view.available, false);
  assert.equal(view.status, null);
  assert.equal(view.currentState, null);
  assert.equal(view.doesNotDispatch, true);
  assert.equal(view.dispatchAuthority, "none");
  assert.equal(view.canCreate, true);
  assert.equal(view.canConfirm, false);
  assert.equal(view.canCancel, false);
  assert.equal(view.checks.length, 0);
  assert.equal(view.unknownChecks.length, 0);
});

test("clean queued intent exposes confirm but still no dispatch authority", () => {
  const view = describeDelegationDispatchIntent(intent);
  assert.equal(view.available, true);
  assert.equal(view.status, "queued_for_confirmation");
  assert.equal(view.currentState, "queued_for_confirmation");
  assert.equal(view.requiresHumanConfirmation, true);
  assert.equal(view.doesNotDispatch, true);
  assert.equal(view.dispatchAuthority, "none");
  assert.equal(view.automaticDispatch, false);
  assert.equal(view.automaticReplay, false);
  assert.equal(view.canCreate, false);
  assert.equal(view.canConfirm, true);
  assert.equal(view.canCancel, true);
  assert.equal(view.isTerminal, false);
  assert.deepEqual(view.checks.map((check) => check.tone), ["ok", "ok"]);
  assert.equal(dispatchCheckTone("fail"), "bad");
  assert.equal(dispatchCheckTone("unknown"), "warn");
});

test("blocked intent keeps unknown checks and never derives a confirm", () => {
  const blocked: DelegationDispatchIntent = {
    ...intent,
    status: "blocked",
    currentState: "blocked",
    blockers: ["dependencies_terminal", "dependency_outcome_unknown"],
    recordedBlockers: ["dependencies_terminal", "dependency_outcome_unknown"],
    unknownChecks: ["dependency_outcome_unknown"],
    checks: [
      { id: "plan_status", state: "pass", detail: null },
      {
        id: "dependencies_terminal",
        state: "fail",
        detail: "dependencies are not terminal: plan-base-0123456789",
      },
      {
        id: "dependency_outcome_unknown",
        state: "unknown",
        detail: "dependency outcome is unknown and must not be replayed",
      },
    ],
  };
  const view = describeDelegationDispatchIntent(blocked);
  assert.equal(view.currentState, "blocked");
  assert.equal(view.canConfirm, false);
  assert.equal(view.canCancel, true);
  assert.equal(view.canCreate, false);
  assert.deepEqual(view.unknownChecks, ["dependency_outcome_unknown"]);
  assert.deepEqual(view.blockers, blocked.blockers);
  assert.deepEqual(view.checks.map((check) => check.tone), ["ok", "bad", "warn"]);
});

test("confirmed and canceled intents are terminal and not actionable", () => {
  const confirmed = describeDelegationDispatchIntent({
    ...intent,
    status: "confirmed",
    currentState: "confirmed",
    confirmedAt: 1_600_000_120_000,
  });
  assert.equal(confirmed.isTerminal, true);
  assert.equal(confirmed.canCreate, false);
  assert.equal(confirmed.canConfirm, false);
  assert.equal(confirmed.canCancel, false);
  assert.equal(confirmed.confirmedAt, 1_600_000_120_000);

  const canceled = describeDelegationDispatchIntent({
    ...intent,
    status: "canceled",
    currentState: "canceled",
    canceledAt: 1_600_000_130_000,
  });
  assert.equal(canceled.isTerminal, true);
  assert.equal(canceled.canCreate, false);
  assert.equal(canceled.canConfirm, false);
  assert.equal(canceled.canCancel, false);
  assert.equal(canceled.canceledAt, 1_600_000_130_000);
});

test("HubClient reads, creates, confirms and cancels dispatch intent explicitly", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url, init) => {
        calls.push(`${(init?.method ?? "GET").toUpperCase()} ${String(url)}`);
        return new Response(JSON.stringify({ intent }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }),
  );
  const read = await api.delegationDispatchIntent("delegation-1");
  assert.equal(read.intent.dispatchAuthority, "none");
  assert.equal(read.intent.automaticReplay, false);
  await api.createDelegationDispatchIntent("delegation-1");
  await api.confirmDelegationDispatchIntent("delegation-1");
  await api.cancelDelegationDispatchIntent("delegation-1");
  assert.deepEqual(calls, [
    "GET /api/delegations/delegation-1/dispatch-intent",
    "POST /api/delegations/delegation-1/dispatch-intent",
    "POST /api/delegations/delegation-1/dispatch-intent/confirm",
    "POST /api/delegations/delegation-1/dispatch-intent/cancel",
  ]);
  configureHubClient(createHubClient());
});

test("missing execution returns ApiError 404 rather than an empty receipt", async () => {
  configureHubClient(
    createHubClient({
      fetcher: async () =>
        new Response(JSON.stringify({ error: "delegation execution not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
    }),
  );
  await assert.rejects(
    () => api.delegationExecution("delegation-1"),
    (cause: unknown) => cause instanceof ApiError && cause.status === 404,
  );
  configureHubClient(createHubClient());
});

test("projects scheduler task into read-only display fields", () => {
  assert.deepEqual(delegationScheduleView({
    delegationId: "d1",
    decision: "deferred",
    reason: "workspace_capacity",
    ownerAgentId: "agent-1",
    ownerAgentName: "planner",
    targetHostId: "h1",
    targetWorkspaceId: "w1",
    conflictGroup: "workspace:w1",
    owner: null,
    timeoutSeconds: 60,
    createdAt: 1,
    expiresAt: 10_000,
    acceptanceProfiles: [],
    acceptanceExecution: "blocked",
    execution: "not_started",
  }), {
    decision: "deferred",
    reason: "workspace_capacity",
    conflictGroup: "workspace:w1",
    owner: "unknown",
    ownerAgent: "planner",
    timeout: "60s",
    expiresAt: 10_000,
    acceptance: "blocked",
  });
});

test("batch intent preparation requires all selected tasks admitted and without intents", () => {
  const task = { delegationId: "d1", decision: "admitted", reason: "admitted", ownerAgentId: "agent", ownerAgentName: "main", targetHostId: "h", targetWorkspaceId: "w", conflictGroup: null, owner: null, timeoutSeconds: 1, createdAt: 1, expiresAt: 2, acceptanceProfiles: [], acceptanceExecution: "blocked" as const, execution: "not_started" as const };
  assert.equal(canPrepareDelegationIntents([task], new Set(["d1"])), true);
  assert.equal(canPrepareDelegationIntents([task], new Set(["d1"]), new Set(["d1"])), false);
});

test("batch intent confirmation requires every selected task to be currently confirmable", () => {
  const tasks = [
    { delegationId: "d1", decision: "admitted", reason: "admitted", ownerAgentId: "a", ownerAgentName: "main", targetHostId: "h", targetWorkspaceId: "w", conflictGroup: "h:w", owner: null, timeoutSeconds: 1, createdAt: 1, expiresAt: 2, acceptanceProfiles: [], acceptanceExecution: "blocked" as const, execution: "not_started" as const },
    { delegationId: "d2", decision: "deferred", reason: "global_capacity", ownerAgentId: "a", ownerAgentName: "main", targetHostId: "h", targetWorkspaceId: "w2", conflictGroup: "h:w2", owner: null, timeoutSeconds: 1, createdAt: 1, expiresAt: 2, acceptanceProfiles: [], acceptanceExecution: "blocked" as const, execution: "not_started" as const },
  ];
  const queued = {
    d1: { status: "queued_for_confirmation", currentState: "queued_for_confirmation" },
    d2: { status: "queued_for_confirmation", currentState: "queued_for_confirmation" },
  };
  assert.equal(canConfirmDelegationIntents(tasks, new Set(["d1"]), queued), true);
  assert.equal(canConfirmDelegationIntents(tasks, new Set(["d1", "d2"]), queued), false);
  assert.equal(canConfirmDelegationIntents(tasks, new Set(["d1"]), {
    d1: { status: "queued_for_confirmation", currentState: "blocked" },
  }), false);
});

test("apply preflight renders read-only state and checks with no apply action", () => {
  const preflight: DelegationApplyPreflight = {
    delegationId: "delegation-1",
    revision: "delegation-apply-preflight-v1",
    applyMode: "manual_confirmation_only",
    executionAuthority: "none",
    requiresHumanConfirmation: true,
    state: "ready_for_human_confirmation",
    blockers: [],
    checks: [
      { id: "source_clean", state: "pass", detail: null },
      { id: "worktree_registered", state: "pass", detail: null },
    ],
    source: {
      repositoryRoot: "/srv/repo",
      branch: "main",
      commit: "0123456789abcdef0123456789abcdef01234567",
      clean: true,
    },
    execution: {
      status: "completed_with_diff",
      permission: "workspace",
      branch: "aiaw/delegation-delegati-01234567",
      baseBranch: "main",
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      worktreePath: "/data/delegation-worktrees/delegation-1",
      cleanupStatus: "not_requested",
    },
    evaluatedAt: 1_600_000_100_000,
  };
  const tEn = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate("en-US", key, vars);
  const tZh = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate("zh-CN", key, vars);
  const render = (
    state: DelegationApplyPreflight["state"],
    t: typeof tEn,
  ) => renderToStaticMarkup(
    createElement(DelegationApplyPreflightPanel, {
      preflight: {
        ...preflight,
        state,
        blockers:
          state === "ready_for_human_confirmation"
            ? []
            : ["source_clean"],
      },
      loading: false,
      error: "",
      t,
    }),
  );

  const ready = render("ready_for_human_confirmation", tEn);
  assert.match(ready, /Apply preflight/);
  assert.match(ready, /ready_for_human_confirmation/);
  assert.match(ready, /manual_confirmation_only/);
  assert.match(ready, /Human confirmation/);
  assert.match(ready, />true</);
  assert.match(ready, /Execution authority/);
  assert.match(ready, />none</);
  assert.match(ready, /source_clean/);
  assert.match(ready, /worktree_registered/);
  assert.doesNotMatch(ready, /<button/i);
  assert.doesNotMatch(ready, /<form/i);
  assert.doesNotMatch(ready, /type="checkbox"/i);

  const blocked = render("blocked", tEn);
  assert.match(blocked, /blocked/);
  assert.match(blocked, /Blockers/);
  const unknown = render("outcome_unknown", tZh);
  assert.match(unknown, /应用预检/);
  assert.match(unknown, /outcome_unknown/);
  assert.match(unknown, /只读预检/);
  assert.doesNotMatch(unknown, /<button/i);
});

test("rounds projection keeps current frontier statuses and blocked reasons", () => {
  const rounds = describeDelegationReviewRounds(review);
  assert.equal(rounds.available, true);
  assert.equal(rounds.current, 2);
  assert.equal(rounds.completed, 1);
  assert.equal(rounds.limit, 3);
  assert.deepEqual(rounds.items.map((item) => item.status), [
    "complete",
    "blocked",
    "observing",
  ]);
  assert.deepEqual(rounds.items[1]?.planIds, ["plan-base-0123456789"]);
  assert.deepEqual(rounds.items[1]?.blockedBy, [
    "dependency plan-base-0123456789 is observing",
  ]);

  const empty = describeDelegationReviewRounds({
    ...review,
    rounds: { limit: 2, completed: 0, current: null, items: [] },
  });
  assert.equal(empty.available, true);
  assert.equal(empty.current, null);
  assert.deepEqual(empty.items, []);

  const absent = describeDelegationReviewRounds(null);
  assert.equal(absent.available, false);
  assert.equal(absent.current, null);
  assert.deepEqual(absent.items, []);
});

test("summary states never derive success outside available", () => {
  const available = describeDelegationReviewSummary(review);
  assert.equal(available.summaryStatus, "available");
  assert.equal(available.isSuccess, true);
  assert.equal(available.text, review.summary?.text);
  assert.deepEqual(available.changedFiles, [
    "web/src/views/DelegationReviewDialog.tsx",
  ]);
  assert.equal(available.tests, "unit: 12 passed · web: 3 passed");

  for (const status of ["unavailable", "blocked", "not_generated"] as const) {
    const projected = describeDelegationReviewSummary({
      ...review,
      aggregation: { ...review.aggregation, summaryStatus: status },
      summary: {
        status,
        text: null,
        changedFiles: [],
        tests: null,
        failureReason: status === "blocked" ? "waiting for a Host" : null,
      },
    });
    assert.equal(projected.summaryStatus, status);
    assert.equal(projected.isSuccess, false);
  }

  const bounded = describeDelegationReviewSummary({
    ...review,
    summary: {
      status: "available",
      text: "x".repeat(1_000),
      changedFiles: Array.from({ length: 12 }, (_, index) => `src/f${index}.ts`),
      tests: "y".repeat(1_000),
      failureReason: null,
    },
  });
  assert.ok((bounded.text?.length ?? 0) <= 600);
  assert.ok(bounded.text?.endsWith("..."));
});

test("live roundProjection projects the selected plan's frontier and summary", () => {
  const rounds = describeDelegationReviewRounds(projectedReview, "plan-base-0123456789");
  assert.equal(rounds.available, true);
  assert.equal(rounds.state, "round_ready");
  assert.equal(rounds.current, 2);
  assert.equal(rounds.completed, 0);
  assert.equal(rounds.limit, 3);
  assert.deepEqual(rounds.items.map((item) => item.status), ["blocked"]);
  assert.match(rounds.items[0]?.blockedBy[0] ?? "", /dependency_failed/);

  const blocked = describeDelegationReviewSummary(
    projectedReview,
    "plan-base-0123456789",
  );
  assert.equal(blocked.summaryStatus, "blocked");
  assert.equal(blocked.isSuccess, false);
  assert.equal(blocked.failureReason, "dependency execution failed");
});

test("rounds section renders status, blocked reasons and summary without controls", () => {
  const tEn = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate("en-US", key, vars);
  const tZh = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
    translate("zh-CN", key, vars);
  const render = (entry: DelegationReview | null, t: typeof tEn) =>
    renderToStaticMarkup(
      createElement(DelegationRoundsSection, { review: entry, error: "", t }),
    );

  const english = render(review, tEn);
  assert.match(english, /Rounds/);
  assert.match(english, /Current round/);
  assert.match(english, /dependency plan-base-0123456789 is observing/);
  assert.match(english, /unit: 12 passed/);
  assert.match(english, /Read-only round projection/);
  assert.doesNotMatch(english, /<button/i);
  assert.doesNotMatch(english, /<form/i);
  assert.doesNotMatch(english, /<(input|select|textarea)/i);

  const chinese = render(review, tZh);
  assert.match(chinese, /轮次/);
  assert.match(chinese, /当前轮次/);
  assert.match(chinese, /阻塞原因/);

  const noRounds = render(
    { ...review, rounds: { limit: 3, completed: 0, current: null, items: [] } },
    tEn,
  );
  assert.match(noRounds, /No rounds recorded/);
  assert.doesNotMatch(noRounds, /delegation-round-item/);

  const noReview = render(null, tZh);
  assert.match(noReview, /尚未关联受限评审/);
  assert.match(noReview, /汇总状态缺失/);
  assert.match(noReview, /chip--warn/);
  assert.doesNotMatch(noReview, /chip--ok/);

  const unavailable = render(
    {
      ...review,
      summary: {
        status: "unavailable",
        text: null,
        changedFiles: [],
        tests: null,
        failureReason: "summary collector did not run",
      },
    },
    tEn,
  );
  assert.match(unavailable, /No summary is available/);
  assert.match(unavailable, /summary collector did not run/);
  assert.match(unavailable, /chip--warn delegation-rounds-summary-status/);
  assert.doesNotMatch(unavailable, /chip--ok delegation-rounds-summary-status/);
});

test("HubClient reads bounded review rounds and summary through GET", async () => {
  const calls: string[] = [];
  configureHubClient(
    createHubClient({
      fetcher: async (url) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ reviews: [review] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }),
  );
  const result = await api.delegationReviews();
  assert.deepEqual(calls, ["/api/delegation-reviews"]);
  assert.equal(result.reviews[0]?.rounds.current, 2);
  assert.equal(result.reviews[0]?.rounds.items?.[1]?.status, "blocked");
  assert.equal(result.reviews[0]?.summary?.status, "available");
  configureHubClient(createHubClient());
});
