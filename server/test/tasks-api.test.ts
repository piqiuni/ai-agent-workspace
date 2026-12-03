import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-hub-tasks-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "tasks-api-test-secret";

const db = await import("../src/db.js");
const auth = await import("../src/auth.js");
const { availabilityForHost, tasksRouter } = await import("../src/routes/tasks.js");

db.createUser({
  id: "user-a",
  username: "tasks-a",
  passwordHash: "hash",
  role: "member",
});
db.createUser({
  id: "user-b",
  username: "tasks-b",
  passwordHash: "hash",
  role: "member",
});
db.insertHost("user-a", "host-a", {
  name: "Alpha",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:1",
});
db.insertHost("user-b", "host-b", {
  name: "Beta",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:2",
});
db.insertHost("user-a", "host-c", {
  name: "Gamma",
  kind: "ws",
  wsUrl: "ws://127.0.0.1:3",
});

const base = Date.now() - 60_000;
for (let index = 0; index < 5; index += 1) {
  db.recordTurnActivity({
    userId: "user-a",
    hostId: "host-a",
    threadId: "thread-a",
    turnId: `turn-a-${index}`,
    status: "running",
    at: base + index * 1_000,
  });
}
db.recordTurnActivity({
  userId: "user-b",
  hostId: "host-b",
  threadId: "thread-b",
  turnId: "turn-b-0",
  status: "running",
  at: base + 10_000,
});
db.recordHostEvent({
  userId: "user-a",
  hostId: "host-a",
  status: "offline",
  previousStatus: "online",
  errorKind: "unreachable",
  error: "Host could not be reached",
});
db.recordHostEvent({
  userId: "user-a",
  hostId: "host-c",
  status: "online",
  previousStatus: "offline",
  errorKind: null,
  error: null,
});

const app = express();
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
app.use("/api/tasks", tasksRouter);

const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const port = (server.address() as AddressInfo).port;
const baseUrl = `http://127.0.0.1:${port}`;
const cookieA = `ch_session=${auth.createSessionToken("user-a")}`;
const cookieB = `ch_session=${auth.createSessionToken("user-b")}`;

async function call(pathname: string, cookie: string | null = cookieA) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  const response = await fetch(`${baseUrl}${pathname}`, { headers });
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}

test("tasks API is scoped, bounded, and paginated", async (t) => {
  t.after(async () => {
    server.close();
    await once(server, "close").catch(() => undefined);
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

  assert.equal((await call("/api/tasks", null)).status, 401);

  const all = await call("/api/tasks");
  assert.equal(all.status, 200);
  assert.deepEqual(Object.keys(all.body).sort(), ["generatedAt", "nextCursor", "tasks"]);
  const allTasks = all.body.tasks as Array<Record<string, unknown>>;
  assert.equal(allTasks.length, 5);
  assert.ok(allTasks.every((task) => task.kind === "turn"));
  assert.ok(allTasks.every((task) => task.state === "running"));
  assert.ok(allTasks.every((task) => task.availability === "offline"));
  assert.ok(allTasks.every((task) => task.sourceFreshness === "recent"));
  assert.ok(allTasks.every((task) => task.hostId === "host-a"));
  assert.ok(allTasks.every((task) => task.provider === "codex"));
  assert.ok(allTasks.every((task) => Array.isArray(task.allowedActions)));
  assert.deepEqual(all.body.nextCursor, null);
  const json = JSON.stringify(all.body);
  assert.equal(json.includes("prompt"), false);
  assert.equal(json.includes("ws://"), false);

  const onlineOnly = availabilityForHost(
    "user-a",
    db.getHost("user-a", "host-c")!,
    Date.now(),
  );
  assert.equal(onlineOnly.availability, "unknown");
  assert.equal(onlineOnly.freshness, "recent");
  const offlineHistory = availabilityForHost(
    "user-a",
    db.getHost("user-a", "host-a")!,
    Date.now(),
  );
  assert.equal(offlineHistory.availability, "offline");

  const firstPage = await call("/api/tasks?limit=2");
  assert.equal(firstPage.status, 200);
  const firstTasks = firstPage.body.tasks as Array<Record<string, unknown>>;
  assert.deepEqual(
    firstTasks.map((task) => task.nativeId),
    ["turn-a-4", "turn-a-3"],
  );
  const cursor = String(firstPage.body.nextCursor);
  assert.ok(cursor);
  const secondPage = await call(`/api/tasks?limit=2&cursor=${encodeURIComponent(cursor)}`);
  assert.equal(secondPage.status, 200);
  const secondTasks = secondPage.body.tasks as Array<Record<string, unknown>>;
  assert.deepEqual(
    secondTasks.map((task) => task.nativeId),
    ["turn-a-2", "turn-a-1"],
  );
  const secondCursor = String(secondPage.body.nextCursor);
  assert.ok(secondCursor);
  const thirdPage = await call(
    `/api/tasks?limit=2&cursor=${encodeURIComponent(secondCursor)}`,
  );
  assert.equal(thirdPage.status, 200);
  assert.deepEqual(
    (thirdPage.body.tasks as Array<Record<string, unknown>>).map((task) => task.nativeId),
    ["turn-a-0"],
  );
  assert.equal(thirdPage.body.nextCursor, null);
  const pageIds = [
    ...firstTasks,
    ...secondTasks,
    ...(thirdPage.body.tasks as Array<Record<string, unknown>>),
  ].map((task) => task.id);
  assert.equal(new Set(pageIds).size, 5);
  assert.deepEqual(new Set(pageIds), new Set(allTasks.map((task) => task.id)));

  const boundedLow = await call("/api/tasks?limit=0");
  assert.equal(boundedLow.status, 200);
  assert.equal((boundedLow.body.tasks as unknown[]).length, 1);
  const boundedHigh = await call("/api/tasks?limit=999");
  assert.equal(boundedHigh.status, 200);
  assert.equal((boundedHigh.body.tasks as unknown[]).length, 5);
  assert.equal((await call("/api/tasks?limit=abc")).status, 400);
  assert.equal((await call("/api/tasks?cursor=garbage")).status, 400);

  assert.equal((await call("/api/tasks?state=failed")).status, 200);
  assert.deepEqual(
    ((await call("/api/tasks?state=failed")).body.tasks as unknown[]),
    [],
  );
  assert.equal((await call("/api/tasks?state=bogus")).status, 400);
  assert.deepEqual(
    ((await call("/api/tasks?kind=queued_message")).body.tasks as unknown[]),
    [],
  );
  assert.deepEqual(
    ((await call("/api/tasks?kind=host_operation")).body.tasks as unknown[]),
    [],
  );
  assert.equal((await call("/api/tasks?kind=bogus")).status, 400);
  assert.equal((await call("/api/tasks?hostId=host-b")).status, 404);
  assert.equal(
    ((await call("/api/tasks?hostId=host-a")).body.tasks as unknown[]).length,
    5,
  );

  const owned = await call("/api/tasks", cookieB);
  assert.equal(owned.status, 200);
  const ownedTasks = owned.body.tasks as Array<Record<string, unknown>>;
  assert.equal(ownedTasks.length, 1);
  assert.equal(ownedTasks[0]!.hostId, "host-b");
  assert.equal(ownedTasks[0]!.hostName, "Beta");

  const taskId = String(allTasks[0]!.id);
  const operations = await call(`/api/tasks/${encodeURIComponent(taskId)}/operations`);
  assert.equal(operations.status, 200);
  assert.deepEqual(operations.body.operations, []);
  assert.equal(operations.body.taskId, taskId);
  assert.equal(
    (await call(`/api/tasks/${encodeURIComponent(taskId)}/operations`, cookieB)).status,
    404,
  );
  assert.equal((await call("/api/tasks/not-a-task/operations")).status, 404);
  assert.equal(
    (await call("/api/tasks/task:v1:turn:AA/operations")).status,
    404,
  );
});
