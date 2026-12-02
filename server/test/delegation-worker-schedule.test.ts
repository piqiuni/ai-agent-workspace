import assert from "node:assert/strict";
import test from "node:test";
import {
  scheduleDelegationWorkers,
  type DelegationWorkerScheduleCandidate,
  type DelegationWorkerSchedulePlan,
} from "../src/delegationWorkerSchedule.js";

const NOW = 1_000;

function plan(
  id: string,
  createdAt: number,
  options: {
    dependsOn?: string[];
    hostId?: string;
    workspaceId?: string;
    status?: DelegationWorkerSchedulePlan["status"];
    expiresAt?: number;
  } = {},
): DelegationWorkerSchedulePlan {
  return {
    id,
    dependsOn: options.dependsOn ?? [],
    status: options.status ?? "planned",
    expiresAt: options.expiresAt ?? NOW + 60_000,
    targetProviderId: "codex",
    targetHostId: options.hostId ?? "host-1",
    targetWorkspaceId: options.workspaceId ?? "workspace-1",
    permission: "workspace",
    createdAt,
  };
}

function ids(
  candidates: DelegationWorkerScheduleCandidate[],
): string[] {
  return candidates.map((candidate) => candidate.delegationId);
}

test("schedules dependency-ready plans oldest first and skips blocked plans", () => {
  const base = plan("base", 20);
  const dependent = plan("dependent", 10, { dependsOn: [base.id] });
  const independent = plan("independent", 30, {
    hostId: "host-2",
    workspaceId: "workspace-2",
  });
  const blocked = plan("blocked", 1, { dependsOn: [dependent.id] });

  const candidates = scheduleDelegationWorkers({
    plans: [blocked, independent, dependent, base],
    executions: [{ delegationId: base.id, status: "succeeded" }],
    activeWorkers: [],
    maxWorkers: 4,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["dependent", "independent"]);
});

test("active and unknown dependencies block dependents", () => {
  const running = plan("running", 1);
  const unknown = plan("unknown", 2);
  const waitingOnRunning = plan("after-running", 3, {
    dependsOn: [running.id],
  });
  const waitingOnUnknown = plan("after-unknown", 4, {
    dependsOn: [unknown.id],
  });

  const candidates = scheduleDelegationWorkers({
    plans: [running, unknown, waitingOnRunning, waitingOnUnknown],
    executions: [
      { delegationId: running.id, status: "running" },
      { delegationId: unknown.id, status: "outcome_unknown" },
    ],
    activeWorkers: [],
    maxWorkers: 4,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), []);
});

test("terminal dependency states release dependents", () => {
  const failed = plan("failed", 1);
  const canceledPlan = plan("canceled-plan", 2, { status: "canceled" });
  const expiredPlan = plan("expired-plan", 3, { status: "expired" });
  const legacyCanceled = plan("legacy-canceled", 4);
  const completed = plan("completed", 5);
  const dependent = plan("dependent", 6, {
    dependsOn: [
      failed.id,
      canceledPlan.id,
      expiredPlan.id,
      legacyCanceled.id,
      completed.id,
    ],
  });

  const candidates = scheduleDelegationWorkers({
    plans: [failed, canceledPlan, expiredPlan, legacyCanceled, completed, dependent],
    executions: [
      { delegationId: failed.id, status: "failed" },
      { delegationId: legacyCanceled.id, status: "canceled" },
      { delegationId: completed.id, status: "completed_with_diff" },
    ],
    activeWorkers: [],
    maxWorkers: 4,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["dependent"]);
});

test("one start per Host and Workspace per dispatch wave", () => {
  const first = plan("first", 1, { hostId: "host-a", workspaceId: "workspace-a" });
  const sameHost = plan("same-host", 2, {
    hostId: "host-a",
    workspaceId: "workspace-b",
  });
  const sameWorkspace = plan("same-workspace", 3, {
    hostId: "host-b",
    workspaceId: "workspace-a",
  });
  const independent = plan("independent", 4, {
    hostId: "host-b",
    workspaceId: "workspace-b",
  });

  const candidates = scheduleDelegationWorkers({
    plans: [first, sameHost, sameWorkspace, independent],
    executions: [],
    activeWorkers: [],
    maxWorkers: 4,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["first", "independent"]);
});

test("active Worker scopes remain occupied", () => {
  const sameHost = plan("same-host", 1, {
    hostId: "host-a",
    workspaceId: "workspace-b",
  });
  const sameWorkspace = plan("same-workspace", 2, {
    hostId: "host-b",
    workspaceId: "workspace-a",
  });
  const independent = plan("independent", 3, {
    hostId: "host-b",
    workspaceId: "workspace-b",
  });

  const candidates = scheduleDelegationWorkers({
    plans: [sameHost, sameWorkspace, independent],
    executions: [],
    activeWorkers: [
      {
        delegationId: "already-running",
        hostId: "host-a",
        workspaceId: "workspace-a",
      },
    ],
    maxWorkers: 4,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["independent"]);
});

test("existing runtime execution scopes remain occupied", () => {
  const running = plan("runtime-running", 0, {
    hostId: "host-a",
    workspaceId: "workspace-a",
  });
  const sameHost = plan("same-host", 1, {
    hostId: "host-a",
    workspaceId: "workspace-b",
  });
  const sameWorkspace = plan("same-workspace", 2, {
    hostId: "host-b",
    workspaceId: "workspace-a",
  });
  const independent = plan("independent", 3, {
    hostId: "host-b",
    workspaceId: "workspace-b",
  });

  const candidates = scheduleDelegationWorkers({
    plans: [running, sameHost, sameWorkspace, independent],
    executions: [{ delegationId: running.id, status: "running" }],
    activeWorkers: [],
    maxWorkers: 2,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["independent"]);
});

test("maxWorkers and prior executions bound the wave", () => {
  const completed = plan("completed", 0, {
    hostId: "host-c",
    workspaceId: "workspace-c",
  });
  const plans = [
    completed,
    plan("oldest", 1, { hostId: "host-a", workspaceId: "workspace-a" }),
    plan("middle", 2, { hostId: "host-b", workspaceId: "workspace-b" }),
    plan("newest", 3, { hostId: "host-c", workspaceId: "workspace-c" }),
  ];

  const candidates = scheduleDelegationWorkers({
    plans,
    executions: [{ delegationId: completed.id, status: "succeeded" }],
    activeWorkers: [],
    maxWorkers: 2,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["oldest", "middle"]);
});

test("dispatch authorization and expiration are enforced", () => {
  const expired = plan("expired", 1, { expiresAt: NOW });
  const unconfirmed = plan("unconfirmed", 2);
  const confirmed = plan("confirmed", 3);

  const candidates = scheduleDelegationWorkers({
    plans: [expired, unconfirmed, confirmed],
    executions: [],
    activeWorkers: [],
    dispatchConfirmedIds: new Set([expired.id, confirmed.id]),
    maxWorkers: 4,
    now: NOW,
  });

  assert.deepEqual(ids(candidates), ["confirmed"]);
});
