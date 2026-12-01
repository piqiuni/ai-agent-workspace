import assert from "node:assert/strict";
import test from "node:test";

const { isHarnessContextItem, withoutHarnessContext } = await import(
  "../src/chatProjection.js"
);
const { scanRollout } = await import("../src/rollout.js");
const { mapTurn } = await import("../src/sessions.js");

function harnessMessage(id: string, turnId?: string): Record<string, unknown> {
  return {
    timestamp: "2026-11-25T00:00:00.000Z",
    type: "response_item",
    payload: {
      type: "message",
      id,
      role: "user",
      turn_id: turnId,
      content: [{ type: "input_text", text: "# AGENTS.md instructions" }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["agents_md.instructions", "environments.environment_context"],
        content_item_metadata: [
          { provenance: { type: "agents_md" } },
          { provenance: { type: "harness", hook: false } },
        ],
      },
    },
  };
}

const realUser = {
  type: "message",
  id: "user-1",
  role: "user",
  content: [{ type: "input_text", text: "real user text" }],
  internal_chat_message_metadata_passthrough: {
    content_item_kinds: ["user.text"],
    content_item_metadata: [{ provenance: { type: "user" } }],
  },
};

test("session-start harness context is classified without a turn id", () => {
  assert.equal(isHarnessContextItem(harnessMessage("context-1").payload), true);
  assert.equal(isHarnessContextItem(realUser), false);
  assert.equal(isHarnessContextItem({ ...realUser, role: "assistant" }), false);
  assert.equal(isHarnessContextItem({ ...harnessMessage("ctx").payload, role: "developer" }), false);
});

test("missing, unknown or mixed metadata fails open", () => {
  const userItem = { type: "message", role: "user", content: [] };
  assert.equal(isHarnessContextItem(userItem), false);
  assert.equal(
    isHarnessContextItem({
      ...userItem,
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: [{ provenance: { type: "tool" } }],
      },
    }),
    false,
  );
  assert.equal(
    isHarnessContextItem({
      ...userItem,
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["legacy.context"],
      },
    }),
    false,
  );
  assert.equal(
    isHarnessContextItem({
      ...realUser,
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["user.text", "agents_md.instructions"],
        content_item_metadata: [
          { provenance: { type: "user" } },
          { provenance: { type: "agents_md" } },
        ],
      },
    }),
    false,
  );
  assert.equal(
    isHarnessContextItem({
      ...userItem,
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: [{ provenance: "user" }],
      },
    }),
    false,
  );
});

test("structured harness kinds and environment provenance are classified", () => {
  assert.equal(
    isHarnessContextItem({
      type: "userMessage",
      id: "context-2",
      content: [{ type: "text", text: "<environment_context>" }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["harness.context"],
      },
    }),
    true,
  );
  assert.equal(
    isHarnessContextItem({
      type: "userMessage",
      id: "context-3",
      content: [{ type: "text", text: "<environment_context>" }],
      internal_chat_message_metadata_passthrough: {
        content_item_metadata: [{ provenance: { type: "environment_context" } }],
      },
    }),
    true,
  );
  assert.equal(
    isHarnessContextItem({
      type: "userMessage",
      id: "context-4",
      content: [{ type: "text", text: "what is environment_context?" }],
      internal_chat_message_metadata_passthrough: {
        content_item_kinds: ["generic.question"],
      },
    }),
    false,
  );
});

// App-server ThreadItem payloads carry no provenance metadata, so the projection
// must not guess from text: an unlabelled item is always kept.
test("unlabelled harness-looking text is kept", () => {
  assert.equal(
    isHarnessContextItem({
      type: "userMessage",
      id: "unlabelled",
      content: [{ type: "text", text: "# AGENTS.md instructions\n<INSTRUCTIONS>" }],
    }),
    false,
  );
});

test("projection keeps real user and assistant items in order", () => {
  const items = [harnessMessage("context-1").payload, realUser, { type: "agentMessage", id: "a-1" }];
  assert.deepEqual(
    withoutHarnessContext(items).map((item) => (item as { id: string }).id),
    ["user-1", "a-1"],
  );
});

test("rollout scan drops harness context but keeps user and assistant", () => {
  const lines = [
    {
      timestamp: "2026-11-25T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    harnessMessage("context-1", "turn-1"),
    {
      timestamp: "2026-11-25T00:00:02.000Z",
      type: "response_item",
      payload: realUser,
    },
    {
      timestamp: "2026-11-25T00:00:03.000Z",
      type: "response_item",
      payload: { type: "message", id: "a-1", role: "assistant", content: [] },
    },
  ].map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  assert.deepEqual(
    snapshot.turns.flatMap((turn) => turn.items.map((item) => item.id)),
    ["user-1", "a-1"],
  );
});

test("session-start harness context without a turn id does not create a turn", () => {
  const lines = [harnessMessage("context-start"), harnessMessage("context-start-2")]
    .map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  assert.deepEqual(snapshot.turns, []);
  assert.equal(snapshot.running, false);
});

test("item_completed harness context is dropped alongside response items", () => {
  const lines = [
    {
      timestamp: "2026-11-25T00:00:00.000Z",
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    {
      timestamp: "2026-11-25T00:00:01.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: harnessMessage("context-completed").payload,
      },
    },
    {
      timestamp: "2026-11-25T00:00:02.000Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        turn_id: "turn-1",
        item: { type: "userMessage", id: "user-2", content: [{ type: "text", text: "kept" }] },
      },
    },
  ].map((entry) => JSON.stringify(entry));
  const snapshot = scanRollout(lines.join("\n"), "host-1", "/repo");
  assert.deepEqual(
    snapshot.turns.flatMap((turn) => turn.items.map((item) => item.id)),
    ["user-2"],
  );
});

test("turn projection drops harness context and keeps real items", () => {
  const turn = mapTurn(
    {
      id: "turn-1",
      status: "completed",
      items: [harnessMessage("context-1").payload, realUser, { type: "agentMessage", id: "a-1" }],
    },
    "host-1",
    "/repo",
  );
  assert.deepEqual(
    turn.items.map((item) => item.id),
    ["user-1", "a-1"],
  );
});
