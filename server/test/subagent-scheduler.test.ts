import test from "node:test";
import assert from "node:assert/strict";
import { projectSubagentSchedule } from "../src/subagentScheduler.js";

const plan = (id: string, workspace = "workspace-1") => ({
  id,
  sourceAgentId: "agent-1",
  sourceAgentName: "main",
  targetProviderId: "codex" as const,
  targetHostId: "host-1",
  targetWorkspaceId: workspace,
  targetWorkspaceRoot: `/tmp/${workspace}`,
  permission: "workspace" as const,
  acceptanceProfiles: [{ id: "unit" as const, version: 1, status: "recorded" as const }],
  acceptanceExecution: "blocked" as const,
  acceptanceCommands: [],
  dependsOn: [],
  status: "planned" as const,
  timeoutSeconds: 300,
  expiresAt: 10_000,
  canceledAt: null,
  createdAt: Number(id.replace(/\D/g, "")) || 1,
  updatedAt: 1,
  executionMode: "preview_only" as const,
  worktreeCreation: false as const,
});

const candidate = (delegationId: string, workspace = "workspace-1") => ({
  delegationId,
  targetHostId: "host-1",
  targetWorkspaceId: workspace,
  createdAt: 1,
  expiresAt: 10_000,
  queueState: "ready" as const,
  executionStatus: null,
  blockedByDependencies: [],
});

test("projects low current-model policy without executing", () => {
  const result = projectSubagentSchedule(
    [plan("d1")],
    [candidate("d1")],
    { computedAt: 100 },
  );
  assert.equal(result.revision, "subagent-scheduler-v1");
  assert.deepEqual(result.policy, {
    model: "current",
    reasoning: "low",
    deepseek: "forbidden",
    execution: "projection_only",
  });
  assert.equal(result.tasks[0]?.execution, "not_started");
  assert.equal(result.tasks[0]?.acceptanceExecution, "blocked");
  assert.equal(result.tasks[0]?.ownerAgentId, "agent-1");
  assert.equal(result.tasks[0]?.ownerAgentName, "main");
  assert.equal(result.tasks[0]?.createdAt, 1);
  assert.equal(result.tasks[0]?.expiresAt, 10_000);
});

test("retains dependencies and defers by host capacity", () => {
  const first = plan("d1");
  const second = { ...plan("d2", "workspace-2"), dependsOn: ["d1"] };
  const result = projectSubagentSchedule(
    [first, second],
    [candidate("d1"), candidate("d2", "workspace-2")],
    { computedAt: 100, maxParallel: 1, maxPerHost: 1 },
  );
  assert.equal(result.tasks[1]?.decision, "deferred");
  assert.equal(result.tasks[1]?.reason, "global_capacity");
  assert.deepEqual(result.tasks[1]?.dependsOn, ["d1"]);
  assert.equal(result.tasks[1]?.conflictGroup, "host-1:workspace-2");
});
