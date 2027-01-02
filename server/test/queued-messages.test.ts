import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import express, { type Request } from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { listenOnEphemeralPort } from "./ephemeral-port.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-queued-messages-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "queued-messages-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { sessionsRouter } = await import("../src/routes/sessions.js");
const { tasksRouter } = await import("../src/routes/tasks.js");
const { parseTaskId } = await import("../src/taskProjection.js");

const HOUR_MS = 60 * 60 * 1_000;

const appServerHttp = createServer();
const appServer = new WebSocketServer({ server: appServerHttp });
const sockets = new Set<WebSocket>();
const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
let failQueue = false;

function respond(socket: WebSocket, id: number, result: unknown): void {
  socket.send(JSON.stringify({ id, result }));
}

appServer.on("connection", (socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  socket.on("message", (raw) => {
    const request = JSON.parse(raw.toString()) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
    };
    if (request.id === undefined || !request.method) return;
    rpcCalls.push({ method: request.method, params: request.params ?? {} });
    if (request.method === "initialize") {
      respond(socket, request.id, {
        userAgent: "Codex Desktop/0.172.0 queued-fixture",
        codexHome: "/tmp/queued-fixture",
      });
      return;
    }
    if (request.method === "command/exec") {
      respond(socket, request.id, {
        exitCode: 0,
        stdout: "SOVREL_COMMAND_RUNNER_OK\n",
        stderr: "",
      });
      return;
    }
    if (request.method === "thread/start") {
      respond(socket, request.id, {
        thread: {
          id: "managed-thread-1",
          name: "Managed queued fixture",
          cwd: "/tmp/queued-fixture",
          model: "gpt-fixture",
          status: "idle",
        },
      });
      return;
    }
    if (request.method === "thread/read") {
      respond(socket, request.id, {
        thread: {
          id: request.params?.threadId,
          name: "Managed queued fixture",
          cwd: "/tmp/queued-fixture",
          status: { type: "idle", activeFlags: [] },
        },
      });
      return;
    }
    if (request.method === "thread/turns/list") {
      respond(socket, request.id, {
        data: [{ id: "turn-active", status: "inProgress" }],
      });
      return;
    }
    if (request.method === "thread/resume") {
      respond(socket, request.id, {
        thread: { id: request.params?.threadId, status: "idle" },
      });
      return;
    }
    if (request.method === "thread/queue/add") {
      if (failQueue) {
        socket.send(JSON.stringify({
          id: request.id,
          error: { code: -32000, message: "fixture rejected the queue write" },
        }));
      } else {
        respond(socket, request.id, {});
      }
      return;
    }
    if (request.method === "turn/steer") {
      respond(socket, request.id, {});
      return;
    }
    if (request.method === "turn/start") {
      respond(socket, request.id, {
        turn: { id: "turn-started", status: "inProgress" },
      });
      return;
    }
    respond(socket, request.id, {});
  });
});
const { port: appServerPort } = await listenOnEphemeralPort(() => appServerHttp);

db.createUser({
  id: "user-a",
  username: "queued-a",
  passwordHash: "hash",
  role: "member",
});
db.createUser({
  id: "user-b",
  username: "queued-b",
  passwordHash: "hash",
  role: "member",
});
db.insertHost("user-a", "host-a", {
  name: "Queue fixture",
  kind: "ws",
  wsUrl: `ws://127.0.0.1:${appServerPort}`,
});
db.insertHost("user-b", "host-b", {
  name: "Other queue fixture",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:1",
});

const app = express();
app.use(express.json());
app.use((req: Request, _res, next) => {
  const header = req.headers.cookie;
  const cookies: Record<string, string> = {};
  if (header) {
    for (const part of header.split(";")) {
      const separator = part.indexOf("=");
      if (separator < 0) continue;
      cookies[part.slice(0, separator).trim()] = part.slice(separator + 1).trim();
    }
  }
  (req as Request & { cookies: Record<string, string> }).cookies = cookies;
  next();
});
app.use("/api/hosts", sessionsRouter);
app.use("/api/tasks", tasksRouter);

const { server, url: baseUrl } = await listenOnEphemeralPort(() => createServer(app));
const cookieA = `ch_session=${auth.createSessionToken("user-a")}`;
const cookieB = `ch_session=${auth.createSessionToken("user-b")}`;

async function call(
  pathname: string,
  init: { method?: string; body?: unknown; cookie?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (init.cookie ?? cookieA) headers.cookie = init.cookie ?? cookieA;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}

function turnStarted(threadId: string, turnId: string): void {
  const startedAt = Date.now();
  for (const socket of sockets) {
    socket.send(JSON.stringify({
      method: "turn/started",
      params: { threadId, turn: { id: turnId, startedAt } },
    }));
  }
}

test("queued message intents require an acknowledged write and settle truthfully", async (t) => {
  t.after(async () => {
    server.close();
    await once(server, "close").catch(() => undefined);
    for (const socket of sockets) socket.terminate();
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => appServerHttp.close(() => resolve()));
    try {
      db.db.close();
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* Windows can hold the sqlite handle briefly */
    }
  });

  const created = await call("/api/hosts/host-a/sessions", {
    method: "POST",
    body: { provider: "codex" },
  });
  assert.equal(created.status, 201);
  assert.equal((created.body as { sessionId: string }).sessionId, "managed-thread-1");

  const queueWrite = await call("/api/hosts/host-a/sessions/managed-thread-1/messages", {
    method: "POST",
    body: { text: "Queued behind the active turn" },
  });
  assert.equal(queueWrite.status, 200);
  assert.deepEqual(queueWrite.body, {
    ok: true,
    mode: "queue",
    queued: true,
    turnId: "turn-active",
  });
  const queueCall = rpcCalls.filter((entry) => entry.method === "thread/queue/add").at(-1);
  const clientMessageId = String(queueCall?.params.clientUserMessageId);
  assert.match(clientMessageId, /^[0-9a-f-]{36}$/i);

  const queued = db.listQueuedMessageIntents("user-a", { hostId: "host-a" });
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.threadId, "managed-thread-1");
  assert.equal(queued[0]?.clientMessageId, clientMessageId);
  assert.equal(queued[0]?.state, "queued");
  assert.equal(queued[0]?.deliveredTurnId, null);

  const rpcBeforeTasks = rpcCalls.length;
  const tasks = await call("/api/tasks?kind=queued_message");
  assert.equal(tasks.status, 200);
  assert.equal(rpcCalls.length, rpcBeforeTasks);
  const queuedTasks = tasks.body.tasks as Array<Record<string, unknown>>;
  assert.equal(queuedTasks.length, 1);
  const task = queuedTasks[0]!;
  assert.equal(task.kind, "queued_message");
  assert.equal(task.state, "queued");
  assert.equal(task.source, "queue_intent");
  assert.equal(task.provider, "codex");
  assert.equal(task.hostId, "host-a");
  assert.equal(task.hostName, "Queue fixture");
  assert.equal(task.availability, "reachable");
  assert.deepEqual(task.allowedActions, []);
  assert.equal(task.conversationId, `conversation:v1:["codex","default","host-a","managed-thread-1"]`);
  const parsed = parseTaskId(String(task.id));
  assert.equal(parsed?.kind, "queued_message");
  assert.deepEqual(parsed?.parts, ["user-a", "host-a", "managed-thread-1", clientMessageId]);
  assert.equal(JSON.stringify(task).includes("Queued behind the active turn"), false);

  turnStarted("managed-thread-1", "turn-drained-1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  const delivered = db.listQueuedMessageIntents("user-a", { hostId: "host-a" });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]?.state, "delivered");
  assert.equal(delivered[0]?.deliveredTurnId, "turn-drained-1");

  // The draining turn is the outcome authority; it must not be duplicated as a
  // second queued_message row.
  const deliveredTasks = await call("/api/tasks");
  assert.equal(deliveredTasks.status, 200);
  const afterDelivery = deliveredTasks.body.tasks as Array<Record<string, unknown>>;
  assert.equal(afterDelivery.some((entry) => entry.kind === "queued_message"), false);
  assert.equal(
    afterDelivery.filter((entry) => entry.kind === "turn" && entry.nativeId === "turn-drained-1")
      .length,
    1,
  );

  const steer = await call("/api/hosts/host-a/sessions/managed-thread-1/messages", {
    method: "POST",
    body: { text: "Steer only", mode: "steer" },
  });
  assert.equal(steer.status, 200);
  assert.equal((steer.body as { mode: string }).mode, "steer");
  assert.equal(db.listQueuedMessageIntents("user-a", { hostId: "host-a" }).length, 1);

  failQueue = true;
  const failedQueue = await call("/api/hosts/host-a/sessions/managed-thread-1/messages", {
    method: "POST",
    body: { text: "Rejected queue write" },
  });
  assert.equal(failedQueue.status, 502);
  assert.equal(db.listQueuedMessageIntents("user-a", { hostId: "host-a" }).length, 1);
  const queueAttempts = rpcCalls.filter((entry) => entry.method === "thread/queue/add");
  assert.equal(queueAttempts.length, 2);

  // An intent that never sees a draining turn becomes outcome_unknown, not a
  // fabricated failure or success.
  const staleAt = Date.now() - 2 * 24 * HOUR_MS;
  assert.equal(db.recordQueuedMessageIntent({
    userId: "user-a",
    hostId: "host-a",
    threadId: "managed-thread-1",
    clientMessageId: "stale-client-message",
    at: staleAt,
  }), true);
  const expired = db.listQueuedMessageIntents("user-a", { hostId: "host-a" })
    .find((entry) => entry.clientMessageId === "stale-client-message");
  assert.equal(expired?.state, "outcome_unknown");
  const expiredTasks = await call("/api/tasks?state=outcome_unknown");
  const unknownItem = (expiredTasks.body.tasks as Array<Record<string, unknown>>)
    .find((entry) => entry.kind === "queued_message");
  assert.equal(unknownItem?.state, "outcome_unknown");
  assert.deepEqual(unknownItem?.allowedActions, []);

  // Intents stay owner-scoped even when thread and client identities collide.
  assert.equal(db.recordQueuedMessageIntent({
    userId: "user-b",
    hostId: "host-b",
    threadId: "managed-thread-1",
    clientMessageId: "other-user-message",
  }), true);
  assert.equal(
    db.listQueuedMessageIntents("user-a").some(
      (entry) => entry.clientMessageId === "other-user-message",
    ),
    false,
  );
  const otherUserTasks = await call("/api/tasks?kind=queued_message", { cookie: cookieB });
  assert.equal(otherUserTasks.status, 200);
  const otherUserItems = otherUserTasks.body.tasks as Array<Record<string, unknown>>;
  assert.equal(otherUserItems.length, 1);
  assert.equal(otherUserItems[0]?.hostId, "host-b");
  assert.equal(otherUserItems[0]?.hostName, "Other queue fixture");

  // Reading the task index never replays the accepted queue write.
  const finalRpcCount = rpcCalls.length;
  await call("/api/tasks");
  assert.equal(rpcCalls.length, finalRpcCount);
  assert.equal(rpcCalls.filter((entry) => entry.method === "thread/queue/add").length, 2);

  // A read projects elapsed evidence without expiring or pruning rows.
  assert.equal(db.recordQueuedMessageIntent({
    userId: "user-a",
    hostId: "host-a",
    threadId: "managed-thread-1",
    clientMessageId: "read-only-expired",
    at: Date.now() - 2 * 24 * HOUR_MS,
  }), true);
  const queueRowsBefore = db.db
    .prepare("SELECT * FROM queued_message_intents ORDER BY id")
    .all();
  const runtimeRowsBefore = db.db
    .prepare("SELECT * FROM delegation_runtime_runs ORDER BY execution_id")
    .all();
  const readRpcCount = rpcCalls.length;
  const readOnly = await call("/api/tasks?kind=queued_message");
  const readOnlyTask = (readOnly.body.tasks as Array<Record<string, unknown>>)
    .find((entry) => {
      const parsed = parseTaskId(String(entry.id));
      return parsed?.kind === "queued_message"
        && parsed.parts[3] === "read-only-expired";
    });
  assert.equal(readOnlyTask?.state, "outcome_unknown");
  assert.deepEqual(readOnlyTask?.allowedActions, []);
  assert.equal(rpcCalls.length, readRpcCount);
  assert.deepEqual(
    db.db.prepare("SELECT * FROM queued_message_intents ORDER BY id").all(),
    queueRowsBefore,
  );
  assert.deepEqual(
    db.db.prepare("SELECT * FROM delegation_runtime_runs ORDER BY execution_id").all(),
    runtimeRowsBefore,
  );
  assert.equal(
    (db.db
      .prepare("SELECT state FROM queued_message_intents WHERE client_message_id = ?")
      .get("read-only-expired") as { state: string }).state,
    "queued",
  );
  assert.equal(db.markQueuedMessagesDelivered({
    userId: "user-a",
    hostId: "host-a",
    threadId: "managed-thread-1",
    turnId: "turn-after-expiry",
    at: Date.now(),
  }), 0);
  assert.equal(
    (db.db
      .prepare("SELECT state FROM queued_message_intents WHERE client_message_id = ?")
      .get("read-only-expired") as { state: string }).state,
    "queued",
  );
});
