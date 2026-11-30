import assert from "node:assert/strict";
import test from "node:test";
import { candidatesFromQueue, projectDelegationAdmission } from "../src/delegationAdmission.js";

function candidate(id: string, patch: Partial<Parameters<typeof projectDelegationAdmission>[0][number]> = {}) {
  return {
    delegationId: id,
    targetHostId: "host-a",
    targetWorkspaceId: id,
    createdAt: Number(id.slice(1)),
    expiresAt: 100,
    queueState: "ready" as const,
    executionStatus: null,
    blockedByDependencies: [],
    ...patch,
  };
}

test("admits independent ready work up to global and workspace limits", () => {
  const result = projectDelegationAdmission(
    [
      candidate("d1"),
      candidate("d2", { targetWorkspaceId: "workspace-b" }),
      candidate("d3", { targetHostId: "host-b", targetWorkspaceId: "workspace-c" }),
    ],
    { computedAt: 1, maxParallel: 2, maxPerHost: 2 },
  );
  assert.deepEqual(result.admitted, ["d1", "d2"]);
  assert.equal(result.decisions[2]?.reason, "global_capacity");
});

test("serializes work in one workspace and defers blocked or active plans", () => {
  const result = projectDelegationAdmission(
    [
      candidate("d1", { targetWorkspaceId: "same" }),
      candidate("d2", { targetWorkspaceId: "same" }),
      candidate("d3", { queueState: "active" }),
      candidate("d4", { blockedByDependencies: ["d0"] }),
      candidate("d5", { expiresAt: 1 }),
    ],
    { computedAt: 10, maxParallel: 5, maxPerHost: 5 },
  );
  assert.deepEqual(result.admitted, ["d1"]);
  assert.equal(result.decisions.find((entry) => entry.delegationId === "d2")?.reason, "workspace_capacity");
  assert.equal(result.decisions.find((entry) => entry.delegationId === "d3")?.reason, "not_ready");
  assert.equal(result.decisions.find((entry) => entry.delegationId === "d5")?.reason, "expired");
});

test("builds admission candidates from queue entries without inventing state", () => {
  const result = candidatesFromQueue(
    [
      { id: "d1", targetHostId: "h1", targetWorkspaceId: "w1", createdAt: 2, expiresAt: 20 },
      { id: "d2", targetHostId: "h2", targetWorkspaceId: "w2", createdAt: 1, expiresAt: 20 },
    ],
    [{
      delegationId: "d1",
      dependsOn: [],
      blockedByDependencies: [],
      queueState: "ready",
      planStatus: "planned",
      executionStatus: null,
      expiresAt: 20,
    }],
  );
  assert.deepEqual(result.map((entry) => entry.delegationId), ["d1"]);
  assert.equal(result[0]?.targetHostId, "h1");
});
