import assert from "node:assert/strict";
import test from "node:test";
import {
  CODEX_PROTOCOL_DESCRIPTOR,
  CODEX_PROTOCOL_DESCRIPTOR_VERSION,
  observeCodexNotification,
} from "../src/codexProtocolObserver.js";

test("describes the versioned read-only protocol surface", () => {
  assert.equal(CODEX_PROTOCOL_DESCRIPTOR.version, CODEX_PROTOCOL_DESCRIPTOR_VERSION);
  assert.deepEqual(CODEX_PROTOCOL_DESCRIPTOR.readMethods, [
    "initialize",
    "thread/list",
    "thread/read",
    "thread/loaded/list",
  ]);
  assert.deepEqual(CODEX_PROTOCOL_DESCRIPTOR.observedNotifications, [
    "turn/started",
    "turn/completed",
    "item/started",
    "item/completed",
  ]);
  assert.deepEqual(CODEX_PROTOCOL_DESCRIPTOR.writeMethods, [
    "thread/start",
    "thread/fork",
    "turn/start",
    "turn/interrupt",
  ]);
  assert.equal(CODEX_PROTOCOL_DESCRIPTOR.observationMode, "read_only");
});

test("observes known notifications and redacts paths", () => {
  const observed = observeCodexNotification(
    {
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: {
          id: "turn-1",
          status: "failed",
          completedAt: 1_800_000_000,
          error: {
            message: "failed at C:\\Users\\alice\\repo\\rollout.jsonl",
            codexErrorInfo: "internalServerError",
          },
        },
      },
    },
    1_800_000_000_000,
  );
  assert.deepEqual(observed, {
    protocol: CODEX_PROTOCOL_DESCRIPTOR_VERSION,
    kind: "turn",
    method: "turn/completed",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: null,
    status: "failed",
    itemType: null,
    errorCode: "internalServerError",
    error: "failed at <path>",
    at: 1_800_000_000_000,
  });
});

test("fails closed for unknown methods and malformed params", () => {
  assert.equal(observeCodexNotification({ method: "provider/secret", params: {} }), null);
  assert.equal(observeCodexNotification({ method: "thread/started", params: {} }), null);
  assert.equal(
    observeCodexNotification({ method: "turn/completed", params: { threadId: "thread-1" } }),
    null,
  );
  assert.equal(
    observeCodexNotification({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status: "unknown" } },
    }),
    null,
  );
  assert.equal(observeCodexNotification(undefined), null);
});

test("observes item identity without retaining item payload", () => {
  const observed = observeCodexNotification(
    {
      method: "item/completed",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        item: {
          id: "item-1",
          type: "agentMessage",
          text: "secret transcript should not be retained",
        },
      },
    },
    1_800_000_000_000,
  );
  assert.deepEqual(observed, {
    protocol: CODEX_PROTOCOL_DESCRIPTOR_VERSION,
    kind: "item",
    method: "item/completed",
    threadId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    status: "completed",
    itemType: "agentMessage",
    errorCode: null,
    error: null,
    at: 1_800_000_000_000,
  });
});
