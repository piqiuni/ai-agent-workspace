import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";

const port = Number(process.env.RESOURCE_BASELINE_FIXTURE_PORT);
const codexHome = process.env.RESOURCE_BASELINE_CODEX_HOME || os.tmpdir();
const now = Math.floor(Date.now() / 1000);
const threadId = "b24d3482-899d-4d1c-81b6-b2da92831d21";
const turnId = "5b4bd481-36a9-48bc-8cb6-33c7cfd26011";
const runningTurnId = "fixture-running-turn";
const workspace =
  process.env.RESOURCE_BASELINE_FIXTURE_WORKSPACE ||
  path.join(os.tmpdir(), "resource-baseline-synthetic-workspace");

const thread = {
  id: threadId,
  name: "Resource baseline conversation",
  cwd: workspace,
  createdAt: now - 60,
  updatedAt: now,
  status: "idle",
  model: "fixture-model",
  preview: "Synthetic transcript for local resource measurement.",
};

const turns = [
  {
    id: turnId,
    status: "completed",
    startedAt: now - 20,
    completedAt: now - 10,
    items: [
      {
        id: "fixture-user-item",
        type: "userMessage",
        content: "Synthetic resource baseline fixture.",
      },
      {
        id: "fixture-agent-item",
        type: "agentMessage",
        content: "Fixture response: no model was called.",
      },
    ],
  },
];

const timeline = [
  { type: "turnStarted", turnId, startedAt: now - 20 },
  ...turns[0].items.map((item) => ({ type: "item", turnId, item })),
  {
    type: "turnCompleted",
    turnId,
    status: "completed",
    startedAt: now - 20,
    completedAt: now - 10,
    durationMs: 10_000,
  },
];

const server = http.createServer((request, response) => {
  if (request.url === "/readyz") {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("ready\n");
    return;
  }
  response.writeHead(404);
  response.end();
});

const sockets = new WebSocketServer({ server });
const pushObserverEvents = () => {
  const at = Date.now();
  for (const socket of sockets.clients) {
    if (socket.readyState !== 1) continue;
    socket.send(JSON.stringify({
      method: "turn/started",
      params: { threadId, turn: { id: turnId, status: "in_progress", startedAt: at } },
    }));
    socket.send(JSON.stringify({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: { id: "fixture-observer-item", status: "completed", type: "agentMessage", completedAt: at },
      },
    }));
    socket.send(JSON.stringify({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed", completedAt: at } },
    }));
  }
};
process.on("message", (message) => {
  if (message?.type === "observer-push") {
    pushObserverEvents();
    return;
  }
  if (message?.type === "observer-running") {
    const at = Date.now();
    for (const socket of sockets.clients) {
      if (socket.readyState !== 1) continue;
      socket.send(JSON.stringify({
        method: "turn/started",
        params: {
          threadId,
          turn: { id: runningTurnId, status: "in_progress", startedAt: at },
        },
      }));
    }
    return;
  }
  if (message?.type !== "approval-fixture") return;
  const frame = message.action === "resolve"
    ? { method: "serverRequest/resolved", params: { threadId, requestId: message.id } }
    : {
        id: message.id,
        method: message.method || "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: "approval-fixture", reason: message.reason },
      };
  for (const socket of sockets.clients) {
    if (socket.readyState === 1) socket.send(JSON.stringify(frame));
  }
});
sockets.on("connection", (socket) => {
  socket.on("message", (raw) => {
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (message.id === undefined || typeof message.method !== "string") return;

    let result = {};
    if (message.method === "initialize") {
      result = { userAgent: "Codex Desktop/0.172.0 (synthetic provider fixture)", codexHome };
    } else if (message.method === "thread/list") {
      result = { data: [thread], nextCursor: null };
    } else if (message.method === "thread/read") {
      result = { thread };
    } else if (message.method === "thread/timeline/list") {
      result = { data: timeline };
    } else if (message.method === "thread/turns/list") {
      result = { data: turns };
    } else if (message.method === "thread/loaded/list") {
      result = { data: [] };
    } else if (message.method === "project/list") {
      result = { data: [] };
    } else if (message.method === "fuzzyFileSearch") {
      result = { files: [{ path: "src/example.ts", root: workspace, file_name: "example.ts" }] };
    }
    socket.send(JSON.stringify({ id: message.id, result }));
  });
});

server.listen(port, "127.0.0.1");
