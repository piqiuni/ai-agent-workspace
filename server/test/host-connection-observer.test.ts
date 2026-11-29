import assert from "node:assert/strict";
import test from "node:test";
import { WebSocketServer, type WebSocket } from "ws";

import { HostConnection } from "../src/rpc/host-connection.js";
import type { HostRow } from "../src/db.js";

async function startServer(): Promise<{
  url: string;
  send: (message: unknown) => void;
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
      protocol: "codex-app-server.v1",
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
