import assert from "node:assert/strict";
import test from "node:test";
import type { PendingRequest } from "../src/rpc/host-connection.js";
import {
  buildHandoffDiagnosis,
  buildRequestInventory,
  classifyServerRequest,
  REQUEST_CATEGORIES,
} from "../src/requestInventory.js";

function request(
  id: string,
  method: string,
  params: Record<string, unknown> = {},
  at = 0,
): PendingRequest {
  return {
    id,
    method,
    params,
    at,
    hostId: "host-a",
    userId: "user-a",
  };
}

test("ServerRequest categories are fixed by protocol method", () => {
  const expected: Record<string, string> = {
    "item/commandExecution/requestApproval": "approval",
    "item/fileChange/requestApproval": "approval",
    "item/permissions/requestApproval": "approval",
    applyPatchApproval: "approval",
    execCommandApproval: "approval",
    "item/tool/requestUserInput": "user-input",
    "mcpServer/elicitation/request": "elicitation",
    "item/tool/call": "tool",
    "account/chatgptAuthTokens/refresh": "auth",
    "attestation/generate": "attestation",
  };
  for (const [method, category] of Object.entries(expected)) {
    assert.equal(classifyServerRequest(method), category);
  }
  assert.equal(classifyServerRequest("item/future/requestApproval"), "other");
  assert.deepEqual(REQUEST_CATEGORIES, [
    "approval",
    "user-input",
    "elicitation",
    "tool",
    "auth",
    "attestation",
    "other",
  ]);
});

test("request inventory keeps exact methods and explicit thread routes", () => {
  const inventory = buildRequestInventory([
    request("a", "item/commandExecution/requestApproval", { threadId: "thread-a" }, 10),
    request("b", "item/tool/requestUserInput", { threadId: "thread-a" }, 20),
    request("c", "mcpServer/elicitation/request", {}, 30),
    request("d", "vendor/unknown/request", { threadId: "thread-b" }),
  ]);

  assert.equal(inventory.total, 4);
  assert.deepEqual(inventory.byCategory, {
    approval: 1,
    "user-input": 1,
    elicitation: 1,
    tool: 0,
    auth: 0,
    attestation: 0,
    other: 1,
  });
  assert.deepEqual(inventory.byMethod, {
    "item/commandExecution/requestApproval": 1,
    "item/tool/requestUserInput": 1,
    "mcpServer/elicitation/request": 1,
    "vendor/unknown/request": 1,
  });
  assert.deepEqual(inventory.items[0], {
    id: "a",
    method: "item/commandExecution/requestApproval",
    category: "approval",
    threadId: "thread-a",
    at: 10,
  });
  assert.equal(inventory.items[2]!.threadId, null);
  assert.equal(inventory.items[3]!.at, 0);
});

test("handoff diagnosis reports blockers without applying a handoff", () => {
  const requests = [
    request("r-1", "item/fileChange/requestApproval", { threadId: "thread-a" }),
    request("r-2", "item/tool/requestUserInput", { threadId: "thread-a" }),
  ];
  const diagnosis = buildHandoffDiagnosis({
    threadId: "thread-a",
    state: { activeTurn: true, pendingApprovals: true, queuedInput: true },
    requests,
    inputControl: { managed: true, channel: "structured", state: "ready" },
    connected: true,
    hostStatus: "online",
  });

  assert.equal(diagnosis.readOnly, true);
  assert.equal(diagnosis.activeTurn, true);
  assert.equal(diagnosis.queuedInput, true);
  assert.equal(diagnosis.pendingApprovals, true);
  assert.equal(diagnosis.pendingRequests.total, 2);
  assert.equal(diagnosis.handoffReady, false);
  assert.deepEqual(diagnosis.blockers.map((blocker) => blocker.code), [
    "active_turn",
    "queued_input",
    "pending_requests",
  ]);
  assert.deepEqual(diagnosis.blockers.at(-1)!.requestIds, ["r-1", "r-2"]);

  for (const [inputControl, code] of [
    [{ managed: false, channel: null, state: "unmanaged" }, "input_unmanaged"],
    [
      { managed: true, channel: "structured", state: "outcome_unknown", operationId: "op-1" },
      "input_outcome_unknown",
    ],
    [{ managed: true, channel: "structured", state: "busy" }, "input_control_busy"],
  ] as const) {
    const blocked = buildHandoffDiagnosis({
      threadId: "thread-a",
      state: { activeTurn: false, pendingApprovals: false, queuedInput: false },
      requests: [],
      inputControl,
      connected: true,
      hostStatus: "online",
    });
    assert.deepEqual(blocked.blockers.map((blocker) => blocker.code), [code]);
    assert.equal(blocked.handoffReady, false);
  }

  const ready = buildHandoffDiagnosis({
    threadId: "thread-a",
    state: { activeTurn: false, pendingApprovals: false, queuedInput: false },
    requests: [],
    inputControl: { managed: true, channel: "structured", state: "ready" },
    connected: true,
    hostStatus: "online",
  });
  assert.deepEqual(ready.blockers, []);
  assert.equal(ready.handoffReady, true);
});
