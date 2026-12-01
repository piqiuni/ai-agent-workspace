import assert from "node:assert/strict";
import test from "node:test";

import type {
  DelegationExecution,
  DelegationExecutionState,
  DelegationPlanRecord,
} from "../src/lib/api";
import { buildDelegationInbox } from "../src/lib/delegationInbox";

function execution(
  delegationId: string,
  status: DelegationExecutionState,
  overrides: Partial<DelegationExecution> = {},
): DelegationExecution {
  return {
    delegationId,
    executor: "fixture",
    status,
    permission: "workspace",
    operationTokenExpiresAt: 0,
    receipt: null,
    errorCode: null,
    error: null,
    cleanup: {
      status: "not_requested",
      requestedAt: null,
      completedAt: null,
      worktreeRemoved: false,
      branchRemoved: false,
      error: null,
    },
    startedAt: 1,
    endedAt: 2,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

function plan(
  id: string,
  status: DelegationExecutionState | null,
  overrides: Partial<DelegationExecution> = {},
): DelegationPlanRecord {
  return {
    id,
    sourceAgentId: "agent-1",
    sourceAgentName: `Planner ${id}`,
    targetProviderId: "codex",
    targetHostId: "host-1",
    targetWorkspaceId: "workspace-1",
    targetWorkspaceRoot: "/repo",
    taskPrompt: "Delegated fixture task",
    permission: "workspace",
    acceptanceProfiles: [],
    acceptanceCommands: [],
    acceptanceExecution: "blocked",
    dependsOn: [],
    status: "planned",
    timeoutSeconds: 60,
    expiresAt: 10,
    canceledAt: null,
    createdAt: 1,
    updatedAt: 2,
    executionMode: "fixture",
    worktreeCreation: false,
    execution: status ? execution(id, status, overrides) : null,
  };
}

test("only persisted failed and completed_with_diff results are listed", () => {
  const inbox = buildDelegationInbox([
    plan("failed-plan", "failed", { errorCode: "executor_failed", error: "boom" }),
    plan("diff-plan", "completed_with_diff"),
    plan("queued-plan", "queued"),
    plan("running-plan", "running"),
    plan("canceled-plan", "canceled"),
    plan("no-execution", null),
  ]);

  assert.deepEqual(
    new Set(inbox.items.map((item) => item.delegationId)),
    new Set(["failed-plan", "diff-plan"]),
  );
  assert.equal(inbox.ignoredExecutions, 3);
  const failed = inbox.items.find((item) => item.delegationId === "failed-plan");
  const diff = inbox.items.find((item) => item.delegationId === "diff-plan");
  assert.equal(failed?.status, "failed");
  assert.equal(failed?.errorCode, "executor_failed");
  assert.equal(diff?.status, "completed_with_diff");
});

test("newest terminal executions sort first", () => {
  const inbox = buildDelegationInbox([
    plan("older", "failed", { endedAt: 10, updatedAt: 10 }),
    plan("newer", "completed_with_diff", { endedAt: 30, updatedAt: 30 }),
    plan("no-ended", "failed", { endedAt: null, updatedAt: 20 }),
  ]);

  assert.deepEqual(inbox.items.map((item) => item.delegationId), ["newer", "no-ended", "older"]);
});

test("completed_with_diff carries receipt summary and failed carries the error", () => {
  const inbox = buildDelegationInbox([
    plan("diff-plan", "completed_with_diff", {
      receipt: {
        baseBranch: "main",
        baseCommit: "abc",
        branch: "aiaw/delegation",
        worktreePath: "/tmp/worktree",
        patch: "patch",
        patchTruncated: false,
        stat: "1 file changed",
        changedFiles: ["M README.md"],
        createdAt: 2,
      },
    }),
    plan("failed-plan", "failed", { errorCode: "workspace_not_repo_root", error: "not a root" }),
  ]);
  const diff = inbox.items.find((item) => item.delegationId === "diff-plan");
  const failed = inbox.items.find((item) => item.delegationId === "failed-plan");

  assert.equal(diff?.changedFiles, 1);
  assert.equal(diff?.baseBranch, "main");
  assert.equal(failed?.error, "not a root");
  assert.equal(failed?.errorCode, "workspace_not_repo_root");
  assert.equal(failed?.changedFiles, 0);
});

test("empty persistence is a successful empty projection", () => {
  assert.deepEqual(buildDelegationInbox([]), { items: [], ignoredExecutions: 0 });
});
