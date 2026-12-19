import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import express from "express";
import { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import { ModelChatService } from "../src/modelGateway/chat/service.js";
import { SqliteModelChatStore } from "../src/modelGateway/chat/sqliteStore.js";
import { createModelGatewayRouter, isDirectLoopbackRequest } from "../src/routes/modelGateway.js";
import { ModelEndpointService } from "../src/modelGateway/service.js";
import type { CanonicalModelEvent } from "../src/modelGateway/providers/openaiCompatibleTypes.js";

const MASTER = Buffer.alloc(32, 0x72);

test("model gateway routes expose owner CRUD, send, and replayable SSE", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL, role TEXT NOT NULL);
    INSERT INTO users VALUES ('user-a', 'owner', 'admin');
  `);
  ensureModelGatewaySchema(db);
  ensureModelGatewayChatSchema(db);
  const endpointRepository = new SqliteModelEndpointRepository(db);
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: () => MASTER,
    newEndpointId: () => "me:v1:00000000-0000-4000-8000-000000000010",
  });
  let id = 0;
  const service = new ModelChatService({
    store: new SqliteModelChatStore(db),
    endpointRepository,
    endpointService,
    adapter: {
      async *streamChat(): AsyncIterable<CanonicalModelEvent> {
        yield { type: "response_started", upstreamRequestId: "up" };
        yield { type: "text_delta", text: "Route reply" };
        yield {
          type: "finish",
          reason: "stop",
          usage: {
            inputTokens: 1,
            cachedInputTokens: null,
            outputTokens: 2,
            reasoningTokens: null,
            totalTokens: 3,
          },
        };
      },
      async listModels() {
        return {
          models: [],
          source: "manual_fallback" as const,
          warningCode: "models_endpoint_unavailable" as const,
          observedAt: 1,
        };
      },
    },
    newId: (kind) => {
      id += 1;
      const prefix = { assistant: "as:v1:", chat: "chat:v1:", message: "msg:v1:", attempt: "ma:v1:" }[kind];
      return `${prefix}00000000-0000-4000-8000-${id.toString(16).padStart(12, "0")}`;
    },
  });
  const app = express();
  app.use(express.json());
  app.use(
    "/api/model-gateway",
    createModelGatewayRouter({
      chatService: service,
      authenticate: (req, _res, next) => {
        (req as express.Request & { user?: { id: string; username: string; role: string } }).user = {
          id: "user-a",
          username: "owner",
          role: "admin",
        };
        next();
      },
    }),
  );
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/model-gateway`;
  const json = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${base}${path}`, init);
    return { response, body: (await response.json()) as Record<string, any> };
  };

  try {
    const createdEndpoint = await json("/endpoints", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        displayName: "Route model",
        protocol: "openai-compatible-chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        networkClass: "loopback",
        authMode: "none",
        models: [{ modelId: "m", capabilities: { streaming: "supported" } }],
      }),
    });
    assert.equal(createdEndpoint.response.status, 201);
    const endpointId = String(createdEndpoint.body.endpoint.id);
    const createdChat = await json("/chats", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const chatId = String(createdChat.body.chat.id);
    const sent = await json(`/chats/${encodeURIComponent(chatId)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        operationId: "00000000-0000-4000-8000-000000000099",
        content: "Hello",
        endpointId,
        modelId: "m",
      }),
    });
    assert.equal(sent.response.status, 202);
    const attemptId = String(sent.body.attempt.id);
    await service.waitForAttempt("user-a", attemptId);
    const stream = await fetch(
      `${base}/chats/${encodeURIComponent(chatId)}/stream?attemptId=${encodeURIComponent(attemptId)}&after=0`,
    );
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
    const sse = await stream.text();
    assert.match(sse, /event: text_delta/);
    assert.match(sse, /Route reply/);
    assert.match(sse, /event: attempt_end/);
    const detail = await json(`/chats/${encodeURIComponent(chatId)}`);
    assert.equal(detail.body.messages.at(-1).content, "Route reply");
    const projection = await json("/projection");
    assert.equal(JSON.stringify(projection.body).includes("11434"), false);
  } finally {
    server.close();
    await once(server, "close").catch(() => undefined);
    db.close();
  }
});

test("direct loopback guard rejects forwarded requests and non-loopback peers", () => {
  const loopback = {
    headers: { host: "127.0.0.1:8060" },
    socket: { remoteAddress: "127.0.0.1" },
  };
  assert.equal(isDirectLoopbackRequest(loopback as never), true);
  assert.equal(
    isDirectLoopbackRequest({
      headers: { host: "127.0.0.1:8060", "x-forwarded-for": "203.0.113.2" },
      socket: { remoteAddress: "127.0.0.1" },
    } as never),
    false,
  );
  assert.equal(
    isDirectLoopbackRequest({
      headers: { host: "example.com" },
      socket: { remoteAddress: "203.0.113.2" },
    } as never),
    false,
  );
});
