import assert from "node:assert/strict";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";

import { HostConnection } from "../src/rpc/host-connection.js";
import type { HostRow } from "../src/db.js";

async function startServer(): Promise<{
  url: string;
  send: (message: unknown) => void;
  dropConnections: () => void;
  close: () => Promise<void>;
}> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const sockets = new Set<WebSocket>();
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw)) as {
        id?: number;
        method?: string;
      };
      if (message.method === "initialize" && message.id !== undefined) {
        socket.send(JSON.stringify({
          id: message.id,
          result: { userAgent: "codex-observer-test", codexHome: "/tmp/observer-home" },
        }));
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("observer test server has no address");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    send(message) {
      const payload = JSON.stringify(message);
      for (const socket of sockets) {
        if (socket.readyState === socket.OPEN) socket.send(payload);
      }
    },
    dropConnections() {
      for (const socket of sockets) socket.close();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.close();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(predicate(), true, "observer event did not arrive before deadline");
}

test("HostConnection exposes a sanitized read-only observer channel", async () => {
  const server = await startServer();
  const host: HostRow = {
    id: "observer-host",
    userId: "observer-user",
    config: { name: "observer", kind: "ws", wsUrl: server.url },
    createdAt: 1,
    updatedAt: 1,
  };
  const connection = new HostConnection(host);
  const events: unknown[] = [];
  const unsubscribe = connection.subscribeObserved((event) => events.push(event));
  try {
    await connection.ensureConnected();
    server.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: {
          id: "turn-1",
          status: "failed",
          error: { message: "failed at C:\\Users\\alice\\repo\\rollout.jsonl" },
        },
      },
    });
    await waitFor(() => events.length === 1);
    assert.deepEqual(events[0], {
      protocol: "codex-app-server.v2",
      kind: "turn",
      method: "turn/completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: null,
      status: "failed",
      itemType: null,
      errorCode: null,
      error: "failed at <path>",
      at: events[0] && typeof events[0] === "object"
        ? (events[0] as { at: number }).at
        : 0,
    });
    assert.equal(JSON.stringify(events[0]).includes("rollout.jsonl"), false);

    server.send({ method: "provider/secret", params: { secret: "must drop" } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(events.length, 1);

    unsubscribe();
    server.send({
      method: "turn/completed",
      params: {
        threadId: "thread-2",
        turn: { id: "turn-2", status: "completed" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(events.length, 1);
  } finally {
    connection.close();
    await server.close();
  }
});

test("HostConnection observation is scoped to the live transport generation", async () => {
  const server = await startServer();
  const host: HostRow = {
    id: "observer-reconnect-host",
    userId: "observer-user",
    config: { name: "observer-reconnect", kind: "ws", wsUrl: server.url },
    createdAt: 1,
    updatedAt: 1,
  };
  const connection = new HostConnection(host);
  const observed: string[] = [];
  const raw: string[] = [];
  connection.subscribeObserved((event) => {
    observed.push(`${event.method}:${event.turnId}`);
  });
  connection.subscribe((event) => {
    if ("method" in event && event.method === "turn/completed") raw.push(event.method);
  });
  connection.subscribeObserved(() => {
    throw new Error("observer consumer failure");
  });
  try {
    await connection.ensureConnected();
    const firstEpoch = connection.connectionEpoch;
    assert.ok(firstEpoch);
    server.send({
      method: "turn/completed",
      params: {
        threadId: "thread-before-reconnect",
        turn: { id: "turn-before-reconnect", status: "completed" },
      },
    });
    await waitFor(() => observed.length === 1 && raw.length === 1);

    server.dropConnections();
    await waitFor(() => !connection.connected);
    assert.equal(connection.connectionEpoch, null);
    assert.deepEqual(observed, ["turn/completed:turn-before-reconnect"]);
    assert.deepEqual(raw, ["turn/completed"]);

    await connection.ensureConnected();
    assert.ok(connection.connectionEpoch);
    assert.notEqual(connection.connectionEpoch, firstEpoch);
    server.send({
      method: "turn/completed",
      params: {
        threadId: "thread-after-reconnect",
        turn: { id: "turn-after-reconnect", status: "completed" },
      },
    });
    await waitFor(() => observed.length === 2 && raw.length === 2);
    assert.deepEqual(observed, [
      "turn/completed:turn-before-reconnect",
      "turn/completed:turn-after-reconnect",
    ]);
    assert.deepEqual(raw, ["turn/completed", "turn/completed"]);
  } finally {
    await connection.closeAsync();
    await server.close();
  }
});

test("observer cursor replays bounded events and reports an expired history gap", async () => {
  const server = await startServer();
  const host: HostRow = {
    id: "observer-replay-host",
    userId: "observer-user",
    config: { name: "observer-replay", kind: "ws", wsUrl: server.url },
    createdAt: 1,
    updatedAt: 1,
  };
  const connection = new HostConnection(host);
  const received: Array<{ turnId: string; cursor: string }> = [];
  const unsubscribe = connection.subscribeObserved((event, cursor) => {
    received.push({ turnId: event.turnId, cursor });
  });
  try {
    await connection.ensureConnected();
    const sendTurn = (turnId: string): void => {
      server.send({
        method: "turn/completed",
        params: {
          threadId: "replay-thread",
          turn: { id: turnId, status: "completed" },
        },
      });
    };

    sendTurn("turn-1");
    await waitFor(() => received.length === 1);
    const firstCursor = received[0]!.cursor;
    sendTurn("turn-2");
    await waitFor(() => received.length === 2);

    const resumed = connection.subscribeObservedWithReplay(firstCursor, () => {});
    assert.equal(resumed.replay.status, "replayed");
    assert.deepEqual(resumed.replay.events.map((entry) => entry.event.turnId), ["turn-2"]);
    assert.equal(resumed.replay.events[0]?.cursor, received[1]?.cursor);
    resumed.unsubscribe();

    for (let index = 0; index < 202; index += 1) sendTurn(`overflow-${index}`);
    await waitFor(() => received.length === 204);
    const expired = connection.subscribeObservedWithReplay(firstCursor, () => {});
    assert.equal(expired.replay.status, "reset");
    assert.equal(expired.replay.reason, "buffer_overrun");
    assert.deepEqual(expired.replay.events, []);
    expired.unsubscribe();

    const epoch = firstCursor.split(":")[0];
    const future = connection.subscribeObservedWithReplay(`${epoch}:9999`, () => {});
    assert.equal(future.replay.status, "reset");
    assert.equal(future.replay.reason, "future_cursor");
    future.unsubscribe();

    const invalid = connection.subscribeObservedWithReplay("not-a-cursor", () => {});
    assert.equal(invalid.replay.status, "reset");
    assert.equal(invalid.replay.reason, "invalid_cursor");
    invalid.unsubscribe();
  } finally {
    unsubscribe();
    await connection.closeAsync();
    await server.close();
  }
});

test("observer cursor is reset when a HostConnection is replaced", async () => {
  const server = await startServer();
  const host: HostRow = {
    id: "observer-replaced-host",
    userId: "observer-user",
    config: { name: "observer-replaced", kind: "ws", wsUrl: server.url },
    createdAt: 1,
    updatedAt: 1,
  };
  const original = new HostConnection(host);
  const replacement = new HostConnection(host);
  let cursor: string | null = null;
  const unsubscribe = original.subscribeObserved((_event, nextCursor) => {
    cursor = nextCursor;
  });
  try {
    await original.ensureConnected();
    server.send({
      method: "turn/completed",
      params: {
        threadId: "replace-thread",
        turn: { id: "replace-turn", status: "completed" },
      },
    });
    await waitFor(() => cursor !== null);
    await replacement.ensureConnected();

    const resumed = replacement.subscribeObservedWithReplay(cursor, () => {});
    assert.equal(resumed.replay.status, "reset");
    assert.equal(resumed.replay.reason, "connection_replaced");
    resumed.unsubscribe();
  } finally {
    unsubscribe();
    await original.closeAsync();
    await replacement.closeAsync();
    await server.close();
  }
});
