import assert from "node:assert/strict";
import test from "node:test";
import type {
  HostRow,
  TurnActivityRow,
  TurnFailureRow,
} from "../src/db.js";
import type { DelegationRuntimeRun } from "../src/delegationRuntime.js";
import type { SessionRelationEndpoint } from "../src/sessionRelationsContract.js";
import {
  decodeTaskCursor,
  delegationTaskState,
  pageTaskItems,
  parseTaskId,
  projectTasks,
  taskIdFor,
  turnTaskState,
  type HostAvailabilityEvidence,
  type TaskItem,
  type TaskPendingApproval,
} from "../src/taskProjection.js";

const host: HostRow = {
  id: "host-a",
  userId: "user-a",
  config: { name: "Alpha", kind: "ssh", sshTarget: "alpha" },
  createdAt: 1,
  updatedAt: 1,
};

function turn(
  turnId: string,
  status: TurnActivityRow["status"],
  updatedAt: number,
  startedAt: number | null = 10,
): TurnActivityRow {
  return {
    id: `row-${turnId}`,
    hostId: host.id,
    threadId: "thread-1",
    turnId,
    status,
    startedAt,
    endedAt: status === "running" ? null : updatedAt,
    updatedAt,
  };
}

function failure(turnId: string, at: number, errorCode = "turn_failed"): TurnFailureRow {
  return {
    id: `failure-${turnId}`,
    userId: host.userId,
    hostId: host.id,
    threadId: "thread-1",
    turnId,
    status: "failed",
    errorCode,
    error: "Provider reported failure",
    at,
  };
}

function run(
  executionId: string,
  state: DelegationRuntimeRun["state"],
  updatedAt = 100,
): DelegationRuntimeRun {
  return {
    executionId,
    userId: host.userId,
    delegationId: `delegation-${executionId}`,
    providerId: "codex",
    hostId: host.id,
    workspaceId: "workspace-a",
    state,
    revision: 1,
    cancelEpoch: 0,
    nativeRunId: state === "running" ? `native-${executionId}` : null,
    adapterVersion: "test",
    capabilityEvidence: null,
    result: null,
    errorCode: state === "failed" ? "runtime_failed" : null,
    error: null,
    startedAt: state === "running" ? 20 : null,
    endedAt: state === "succeeded" || state === "failed" || state === "canceled" ? 30 : null,
    createdAt: 1,
    updatedAt,
  };
}

function availability(
  value: HostAvailabilityEvidence = { availability: "reachable", freshness: "live" },
): Map<string, HostAvailabilityEvidence> {
  return new Map([[host.id, value]]);
}

function approval(
  turnId: string,
  at: number,
  requestId = `approval-${turnId}-${at}`,
  userId = host.userId,
): TaskPendingApproval {
  return {
    userId,
    hostId: host.id,
    requestId,
    threadId: "thread-1",
    turnId,
    at,
  };
}

function pick(items: TaskItem[], nativeId: string): TaskItem {
  const item = items.find((entry) => entry.nativeId === nativeId);
  assert.ok(item, `expected task ${nativeId}`);
  return item;
}

test("turn truth table maps every persisted observation", () => {
  const statuses: Array<TurnActivityRow["status"]> = [
    "running",
    "completed",
    "failed",
    "interrupted",
    "canceled",
    "outcome_unknown",
  ];
  const expected: Record<TurnActivityRow["status"], string> = {
    running: "running",
    completed: "succeeded",
    failed: "failed",
    interrupted: "stopped",
    canceled: "stopped",
    outcome_unknown: "outcome_unknown",
  };
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: statuses.map((status, index) => turn(`turn-${status}`, status, 100 + index)),
    turnFailures: [],
    delegationRuns: [],
  });
  assert.equal(items.length, statuses.length);
  for (const status of statuses) {
    assert.equal(pick(items, `turn-${status}`).state, expected[status]);
    assert.equal(turnTaskState(status), expected[status]);
  }
  assert.ok(items.every((item) => item.kind === "turn"));
  assert.ok(items.every((item) => item.provider === "codex"));
  assert.ok(items.every((item) => item.allowedActions.length === 0));
  assert.ok(!items.some((item) => item.state === "queued"));
  assert.ok(!items.some((item) => item.state === "waiting_approval"));
});

test("failure-only and duplicate turn sources stay one explicit task", () => {
  const duplicate = turn("turn-dup", "running", 200);
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [duplicate, duplicate],
    turnFailures: [failure("turn-dup", 300, "turn_failed")],
    delegationRuns: [],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.state, "failed");
  assert.equal(items[0]!.source, "turn_failure");
  assert.equal(items[0]!.errorCode, "turn_failed");
  assert.equal(items[0]!.updatedAt, 300);
  assert.equal(items[0]!.endedAt, 300);
  assert.equal(items[0]!.startedAt, 10);

  const failureOnly = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [],
    turnFailures: [failure("turn-only-failure", 400)],
    delegationRuns: [],
  });
  assert.equal(failureOnly.length, 1);
  assert.equal(failureOnly[0]!.state, "failed");
  assert.equal("startedAt" in failureOnly[0]!, false);

  const completed = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [turn("turn-completed", "completed", 500)],
    turnFailures: [failure("turn-completed", 400)],
    delegationRuns: [],
  });
  assert.equal(completed.length, 1);
  assert.equal(completed[0]!.state, "succeeded");
  assert.equal(completed[0]!.source, "turn_activity");
  assert.equal("errorCode" in completed[0]!, false);
});

test("pending approval overlays the matching turn once", () => {
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [turn("turn-approval", "running", 100)],
    turnFailures: [],
    pendingApprovals: [
      approval("turn-approval", 200, "approval-older"),
      approval("turn-approval", 300, "approval-newer"),
    ],
    delegationRuns: [],
    titleForThread: () => "Review pending command",
  });

  assert.equal(items.length, 1);
  assert.equal(items[0]!.id, taskIdFor("turn", [host.id, "thread-1", "turn-approval"]));
  assert.equal(items[0]!.state, "waiting_approval");
  assert.equal(items[0]!.source, "approval_request");
  assert.equal(items[0]!.sourceFreshness, "live");
  assert.equal(items[0]!.updatedAt, 300);
  assert.equal(items[0]!.startedAt, 10);
  assert.equal("endedAt" in items[0]!, false);
  assert.equal(items[0]!.title, "Review pending command");
  assert.deepEqual(items[0]!.allowedActions, []);
});

test("approval-only task uses its stable turn identity and disappears when consumed", () => {
  const input = {
    userId: host.userId,
    hosts: [host],
    availability: availability({ availability: "offline", freshness: "stale" }),
    turnActivity: [],
    turnFailures: [],
    pendingApprovals: [approval("turn-before-activity", 400)],
    delegationRuns: [],
    titleForThread: () => "Awaiting approval",
  };
  const pending = projectTasks(input);
  assert.equal(pending.length, 1);
  assert.equal(
    pending[0]!.id,
    taskIdFor("turn", [host.id, "thread-1", "turn-before-activity"]),
  );
  assert.equal(pending[0]!.state, "waiting_approval");
  assert.equal(pending[0]!.source, "approval_request");
  assert.equal(pending[0]!.availability, "offline");
  assert.equal(pending[0]!.sourceFreshness, "stale");
  assert.equal(pending[0]!.nativeId, "turn-before-activity");
  assert.equal(pending[0]!.provider, "codex");
  assert.equal(pending[0]!.hostName, "Alpha");
  assert.ok(pending[0]!.conversationId);
  assert.equal("startedAt" in pending[0]!, false);
  assert.equal("endedAt" in pending[0]!, false);

  assert.deepEqual(projectTasks({ ...input, pendingApprovals: [] }), []);
});

test("pending approvals are owner-scoped and stay one task per turn", () => {
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [],
    turnFailures: [],
    pendingApprovals: [
      approval("turn-a", 500, "approval-a"),
      approval("turn-a", 450, "approval-duplicate"),
      approval("turn-b", 400, "approval-b"),
      approval("turn-foreign", 600, "approval-foreign", "user-b"),
      {
        ...approval("turn-foreign-host", 600, "approval-foreign-host"),
        hostId: "host-b",
      },
    ],
    delegationRuns: [],
  });

  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => item.nativeId).sort(), ["turn-a", "turn-b"]);
  assert.equal(new Set(items.map((item) => item.id)).size, items.length);
  assert.ok(items.every((item) => item.state === "waiting_approval"));
  assert.ok(items.every((item) => item.hostId === host.id));
});

test("delegation runtime is its own sole source of truth", () => {
  const states: Array<DelegationRuntimeRun["state"]> = [
    "queued",
    "dispatching",
    "running",
    "cancel_requested",
    "succeeded",
    "failed",
    "canceled",
    "outcome_unknown",
  ];
  const expected: Record<DelegationRuntimeRun["state"], string> = {
    queued: "queued",
    dispatching: "running",
    running: "running",
    cancel_requested: "cancel_requested",
    succeeded: "succeeded",
    failed: "failed",
    canceled: "stopped",
    outcome_unknown: "outcome_unknown",
  };
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [],
    turnFailures: [],
    delegationRuns: states.map((state, index) => run(`execution-${state}`, state, 100 + index)),
  });
  assert.equal(items.length, states.length);
  for (const [index, state] of states.entries()) {
    const item = items[index]!;
    assert.equal(item.state, expected[state]);
    assert.equal(delegationTaskState(state), expected[state]);
    if (state === "queued" || state === "dispatching" || state === "running") {
      assert.deepEqual(item.allowedActions, [
        {
          id: "cancel_delegation_runtime",
          method: "POST",
          path: `/api/delegations/delegation-execution-${state}/runtime/execution-${state}/cancel`,
        },
      ]);
    } else {
      assert.deepEqual(item.allowedActions, []);
    }
  }
  assert.ok(!items.some((item) => item.kind === "queued_message"));
  assert.ok(!items.some((item) => item.state === "waiting_approval"));
});

test("delegation rows expose source archive state without changing task authority", () => {
  const source: SessionRelationEndpoint = {
    identityKey: "conversation:v1:[\"codex\",\"default\",\"host-a\",\"thread-source\"]",
    hostId: "host-a",
    sessionId: "thread-source",
    resolution: "bound",
    archived: true,
    archivedBy: [
      {
        identityKey: "conversation:v1:[\"codex\",\"default\",\"host-a\",\"thread-parent\"]",
        providerId: "codex",
        hostId: "host-a",
        nativeId: "thread-parent",
      },
    ],
    archivedByUnresolved: false,
  };
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability({ availability: "offline", freshness: "stale" }),
    turnActivity: [],
    turnFailures: [],
    delegationRuns: [run("execution-source", "failed", 350)],
    delegationSources: new Map([["delegation-execution-source", source]]),
  });
  assert.equal(items.length, 1);
  const item = items[0]!;
  assert.equal(item.state, "failed");
  assert.equal(item.availability, "offline");
  assert.equal(item.sourceResolution, "bound");
  assert.equal(item.sourceConversationId, source.identityKey);
  assert.equal(item.sourceArchived, true);
  assert.equal(item.sourceArchivedByUnresolved, false);
  assert.deepEqual(item.allowedActions, []);

  const invalid = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [],
    turnFailures: [],
    delegationRuns: [run("execution-invalid-source", "running", 360)],
    delegationSources: new Map([
      [
        "delegation-execution-invalid-source",
        {
          identityKey: null,
          hostId: null,
          sessionId: null,
          resolution: "unbound",
          archived: false,
          archivedBy: [],
          archivedByUnresolved: false,
        },
      ],
    ]),
  });
  assert.equal(invalid[0]!.sourceResolution, "unbound");
  assert.equal("sourceConversationId" in invalid[0]!, false);
});

test("offline, stopped, and unknown rows expose no retry authority", () => {
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability({ availability: "offline", freshness: "stale" }),
    turnActivity: [
      turn("turn-failed", "failed", 210),
      turn("turn-stopped", "canceled", 220),
      turn("turn-unknown", "outcome_unknown", 230),
    ],
    turnFailures: [],
    delegationRuns: [
      run("execution-failed", "failed", 240),
      run("execution-stopped", "canceled", 250),
      run("execution-unknown", "outcome_unknown", 260),
    ],
  });

  assert.ok(
    items.every(
      (item) =>
        item.availability === "offline"
        && item.allowedActions.every(
          (action) => action.id === "cancel_delegation_runtime",
        ),
    ),
  );
  assert.ok(
    items
      .filter((item) => item.kind === "delegation_run")
      .every((item) => item.allowedActions.length === 0),
  );
  assert.deepEqual(
    items.map((item) => item.state).sort(),
    ["failed", "failed", "outcome_unknown", "outcome_unknown", "stopped", "stopped"],
  );
});

test("availability never rewrites the task state", () => {
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability({ availability: "offline", freshness: "stale" }),
    turnActivity: [turn("turn-running", "running", 100)],
    turnFailures: [],
    delegationRuns: [run("execution-succeeded", "succeeded", 110)],
  });
  const turnItem = pick(items, "turn-running");
  assert.equal(turnItem.state, "running");
  assert.equal(turnItem.availability, "offline");
  assert.equal(turnItem.sourceFreshness, "stale");
  const delegated = items.find(
    (item) => item.kind === "delegation_run" && item.state === "succeeded",
  );
  assert.ok(delegated);
  assert.equal(delegated.state, "succeeded");
  assert.equal(delegated.availability, "offline");

  const noEvidence = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: new Map(),
    turnActivity: [turn("turn-unknown-host", "running", 100)],
    turnFailures: [],
    delegationRuns: [],
  });
  assert.equal(noEvidence[0]!.state, "running");
  assert.equal(noEvidence[0]!.availability, "unknown");
  assert.equal(noEvidence[0]!.sourceFreshness, "unknown");
});

test("provider range has no fabricated success or queue rows", () => {
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [],
    turnFailures: [],
    delegationRuns: [],
  });
  assert.deepEqual(items, []);
});

test("task identities are stable and opaque", () => {
  const input = {
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [turn("turn-1", "running", 100)],
    turnFailures: [],
    delegationRuns: [run("execution-1", "running")],
  };
  const first = projectTasks(input);
  const second = projectTasks(input);
  assert.deepEqual(first.map((item) => item.id), second.map((item) => item.id));
  assert.equal(first[0]!.id.startsWith("task:v1:"), true);
  assert.equal(first[0]!.id.includes(first[0]!.nativeId!), false);
  assert.equal(first[0]!.id.startsWith("row-"), false);
  assert.deepEqual(parseTaskId(first[0]!.id)?.kind, "turn");
  assert.deepEqual(parseTaskId(first[1]!.id)?.kind, "delegation_run");
  assert.equal(parseTaskId("turn:1"), null);
  assert.equal(parseTaskId("task:v1:unknown:AA"), null);
});

test("pagination is stable across equal timestamps", () => {
  const items: TaskItem[] = [
    {
      id: taskIdFor("turn", ["host-a", "thread-1", "turn-1"]),
      kind: "turn",
      state: "running",
      availability: "reachable",
      provider: "codex",
      hostId: "host-a",
      hostName: "Alpha",
      updatedAt: 100,
      source: "turn_activity",
      sourceFreshness: "live",
      allowedActions: [],
    },
    {
      id: taskIdFor("turn", ["host-a", "thread-1", "turn-2"]),
      kind: "turn",
      state: "running",
      availability: "reachable",
      provider: "codex",
      hostId: "host-a",
      hostName: "Alpha",
      updatedAt: 100,
      source: "turn_activity",
      sourceFreshness: "live",
      allowedActions: [],
    },
    {
      id: taskIdFor("turn", ["host-a", "thread-1", "turn-3"]),
      kind: "turn",
      state: "running",
      availability: "reachable",
      provider: "codex",
      hostId: "host-a",
      hostName: "Alpha",
      updatedAt: 90,
      source: "turn_activity",
      sourceFreshness: "live",
      allowedActions: [],
    },
  ];
  const first = pageTaskItems(items, 2, null);
  assert.equal(first.items.length, 2);
  assert.equal(first.items[0]!.updatedAt, 100);
  assert.equal(first.items[1]!.updatedAt, 100);
  assert.ok(first.items[0]!.id < first.items[1]!.id);
  assert.ok(first.nextCursor);
  const cursor = decodeTaskCursor(first.nextCursor!);
  assert.ok(cursor);
  const second = pageTaskItems(items, 2, cursor);
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0]!.updatedAt, 90);
  assert.equal(second.nextCursor, null);
  const combined = [...first.items, ...second.items].map((item) => item.id);
  assert.equal(new Set(combined).size, items.length);
  assert.equal(decodeTaskCursor("not-a-cursor"), null);
});

test("titles are bounded and absolute paths are redacted", () => {
  const items = projectTasks({
    userId: host.userId,
    hosts: [host],
    availability: availability(),
    turnActivity: [turn("turn-title", "running", 100)],
    turnFailures: [],
    delegationRuns: [],
    titleForThread: () => "/home/alpha/private/notes and a long title",
  });
  assert.ok(items[0]!.title);
  assert.equal(items[0]!.title!.includes("/home/alpha/private"), false);
  assert.equal(items[0]!.title!.includes("<path>"), true);
});
