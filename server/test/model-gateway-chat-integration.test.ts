import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import { createDirectModelChatService } from "../src/modelGateway/chat/factory.js";

const MASTER = Buffer.alloc(32, 0x62);
const SECRET = "sk-integration-secret-9988";

test("Direct Chat calls the OpenAI-compatible adapter through the encrypted vault", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('user-a', 'a');
  `);
  ensureModelGatewaySchema(db);
  ensureModelGatewayChatSchema(db);

  let seenAuthorization = "";
  let seenBody: Record<string, unknown> = {};
  let seenHost = "";
  let seenContentLength = "";
  let lookupCalls = 0;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seenAuthorization = String(req.headers.authorization ?? "");
    seenHost = String(req.headers.host ?? "");
    seenContentLength = String(req.headers["content-length"] ?? "");
    seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write(
      'data: {"id":"resp-1","choices":[{"index":0,"delta":{"content":"Integrated "},"finish_reason":null}]}\n\n',
    );
    res.write(
      'data: {"id":"resp-1","choices":[{"index":0,"delta":{"content":"reply"},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
    );
    res.end("data: [DONE]\n\n");
  });
  upstream.listen(0, "127.0.0.2");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const service = createDirectModelChatService({
    database: db,
    getMasterSecret: () => MASTER,
    lookup: async () => {
      lookupCalls += 1;
      return lookupCalls === 1 ? ["127.0.0.2"] : ["127.0.0.1"];
    },
  });
  const originalFetch = globalThis.fetch;
  let globalFetchCalls = 0;
  globalThis.fetch = async () => {
    globalFetchCalls += 1;
    throw new Error("default unpinned fetch must not run");
  };

  try {
    const endpoint = service.createEndpoint("user-a", {
      displayName: "Integration model",
      protocol: "openai-compatible-chat",
      baseUrl: `http://localhost:${address.port}/v1`,
      networkClass: "loopback",
      authMode: "bearer",
      credential: SECRET,
      models: [
        {
          modelId: "integration-model",
          capabilities: { streaming: "supported", toolCalling: "unsupported" },
        },
      ],
    });
    assert.equal(JSON.stringify(endpoint).includes(SECRET), false);
    assert.equal(endpoint.credentialHint, "••••9988");
    const chat = service.createChat("user-a", {});
    const sent = service.sendMessage("user-a", chat.id, {
      operationId: "00000000-0000-4000-8000-000000000777",
      content: "Say hello",
      endpointId: endpoint.id,
      modelId: "integration-model",
    });
    const settled = await service.waitForAttempt("user-a", sent.attempt.id);
    assert.equal(settled.state, "completed");
    assert.equal(settled.usage?.totalTokens, 7);
    assert.equal(lookupCalls, 1);
    assert.equal(globalFetchCalls, 0);
    assert.equal(seenHost, `localhost:${address.port}`);
    assert.ok(Number(seenContentLength) > 0);
    assert.equal(seenAuthorization, `Bearer ${SECRET}`);
    assert.equal(seenBody.model, "integration-model");
    assert.equal(seenBody.stream, true);
    const detail = service.getChat("user-a", chat.id);
    assert.equal(detail.messages.find((message) => message.role === "assistant")?.content, "Integrated reply");
    assert.equal(JSON.stringify(detail).includes(SECRET), false);
  } finally {
    globalThis.fetch = originalFetch;
    upstream.close();
    await once(upstream, "close").catch(() => undefined);
    db.close();
  }
});
