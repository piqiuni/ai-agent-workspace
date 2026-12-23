import assert from "node:assert/strict";
import test from "node:test";

import type { HostRow } from "../src/db.js";
import { queueMessage } from "../src/mobile/composer/sessionInputApplication.js";
import { RpcError } from "../src/rpc/transport.js";

const HOST: HostRow = {
  id: "host-queue",
  userId: "user-queue",
  config: { name: "Queue host", kind: "ws", enabled: true },
  createdAt: 1,
  updatedAt: 1,
};

function connection(error?: unknown) {
  let calls = 0;
  return {
    connected: true,
    calls: () => calls,
    request: async () => {
      calls += 1;
      if (error) throw error;
      return {};
    },
  } as never;
}

test("queue fallback runs only for provable pre-dispatch unsupported RPC", async () => {
  const ambiguous = connection(
    new RpcError("thread/queue/add", "connection lost after dispatch", -32000),
  );
  let legacyCalls = 0;
  await assert.rejects(
    queueMessage(
      ambiguous,
      HOST,
      "thread-1",
      "client-1",
      [{ type: "text", text: "queued" }],
      "queued",
      true,
      () => {
        legacyCalls += 1;
        return { ok: true, stdout: "", stderr: "", code: 0 };
      },
    ),
    /connection lost after dispatch/,
  );
  assert.equal(legacyCalls, 0);

  for (const error of [
    new RpcError("thread/queue/add", "method not found", -32601),
    new RpcError("thread/queue/add", "unsupported method", -32600),
  ]) {
    const unsupported = connection(error);
    let calls = 0;
    const queued = await queueMessage(
      unsupported,
      HOST,
      "thread-1",
      "client-1",
      [{ type: "text", text: "queued" }],
      "queued",
      true,
      () => {
        calls += 1;
        return { ok: true, stdout: "", stderr: "", code: 0 };
      },
    );
    assert.equal(queued, true);
    assert.equal(calls, 1);
  }
});

test("a disconnected connection is a pre-dispatch fallback while attachments stay non-fallback", async () => {
  const disconnected = {
    connected: false,
    request: async () => {
      throw new Error("must not dispatch while disconnected");
    },
  } as never;
  let calls = 0;
  const queued = await queueMessage(
    disconnected,
    HOST,
    "thread-1",
    "client-1",
    [{ type: "text", text: "queued" }],
    "queued",
    true,
    () => {
      calls += 1;
      return { ok: true, stdout: "", stderr: "", code: 0 };
    },
  );
  assert.equal(queued, true);
  assert.equal(calls, 1);

  const attachments = await queueMessage(
    connection(new RpcError("thread/queue/add", "method not found", -32601)),
    HOST,
    "thread-1",
    "client-1",
    [{ type: "localImage", media: "attachment" }],
    "",
    false,
    () => {
      throw new Error("attachments cannot use the text-only CLI fallback");
    },
  );
  assert.equal(attachments, false);
});
