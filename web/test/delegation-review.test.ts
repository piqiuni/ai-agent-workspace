import assert from "node:assert/strict";
import test from "node:test";

import {
  api,
  ApiError,
  configureHubClient,
  createHubClient,
  type DelegationExecution,
  type DelegationPlanRecord,
  type DelegationQueueEntry,
  type Host,
  type Workspace,
} from "../src/lib/api";
import {
  dependencyLabel,
  describeDelegationReview,
  receiptCommitLabel,
} from "../src/lib/delegationReview";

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

const queueEntry: DelegationQueueEntry = {
  delegationId: "delegation-1",
  dependsOn: ["plan-base-0123456789", "plan-ready-abcdef"],
  blockedByDependencies: ["plan-base-0123456789"],
  queueState: "blocked_by_dependencies",
  planStatus: "planned",
  executionStatus: null,
  expiresAt: 1_700_000_000_000,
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
