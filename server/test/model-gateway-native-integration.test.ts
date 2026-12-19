import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { createDirectModelChatService } from "../src/modelGateway/chat/factory.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";

const MASTER = Buffer.alloc(32, 0x64);

function sseData(value: unknown): string {
  return `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
}

test("Direct Chat routes all three native protocols through the Windows encrypted vault", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('user-native', 'native');
  `);
  ensureModelGatewaySchema(db);
  ensureModelGatewayChatSchema(db);

  const seen: Array<{
    path: string;
    authorization: string | null;
    anthropicKey: string | null;
    geminiKey: string | null;
    body: Record<string, unknown>;
  }> = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    seen.push({
      path: req.url ?? "",
      authorization: req.headers.authorization ?? null,
      anthropicKey: req.headers["x-api-key"]?.toString() ?? null,
      geminiKey: req.headers["x-goog-api-key"]?.toString() ?? null,
      body,
    });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (req.url === "/v1/messages") {
      res.write(
        sseData({
          type: "message_start",
          message: { id: "anthro-1", usage: { input_tokens: 3, output_tokens: 0 } },
        }),
      );
      res.write(
        sseData({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Anthropic reply" },
        }),
      );
      res.end(
        sseData({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 2 },
        }),
      );
      return;
    }
    if (req.url === "/v1/responses") {
      res.write(
        sseData({
          type: "response.created",
          response: { id: "responses-1" },
        }),
      );
      res.write(
        sseData({
          type: "response.output_text.delta",
          delta: "Responses reply",
        }),
      );
      res.end(
        sseData({
          type: "response.completed",
          response: {
            usage: {
              input_tokens: 4,
              output_tokens: 2,
              total_tokens: 6,
            },
          },
        }),
      );
      return;
    }
    if (req.url === "/v1beta/models/gemini-test:streamGenerateContent?alt=sse") {
      res.write(
        sseData({
          responseId: "gemini-1",
          candidates: [{ content: { parts: [{ text: "Gemini " }] } }],
        }),
      );
      res.end(
        sseData({
          candidates: [
            {
              content: { parts: [{ text: "reply" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 5,
            candidatesTokenCount: 2,
            totalTokenCount: 7,
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("missing");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address && typeof address === "object");
  const service = createDirectModelChatService({
    database: db,
    getMasterSecret: () => MASTER,
    lookup: async () => ["127.0.0.1"],
  });
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const cases = [
    {
      protocol: "anthropic-messages" as const,
      baseUrl: `${baseUrl}/v1`,
      authMode: "anthropic-api-key" as const,
      credential: "anthropic-key-native",
      modelId: "claude-native",
      expected: "Anthropic reply",
      tokens: 5,
    },
    {
      protocol: "openai-responses" as const,
      baseUrl: `${baseUrl}/v1`,
      authMode: "bearer" as const,
      credential: "responses-key-native",
      modelId: "responses-native",
      expected: "Responses reply",
      tokens: 6,
    },
    {
      protocol: "gemini-generate-content" as const,
      baseUrl: `${baseUrl}/v1beta`,
      authMode: "gemini-api-key" as const,
      credential: "gemini-key-native",
      modelId: "gemini-test",
      expected: "Gemini reply",
      tokens: 7,
    },
  ];

  try {
    for (const [index, entry] of cases.entries()) {
      const endpoint = service.createEndpoint("user-native", {
        displayName: entry.protocol,
        protocol: entry.protocol,
        baseUrl: entry.baseUrl,
        networkClass: "loopback",
        authMode: entry.authMode,
        credential: entry.credential,
        models: [
          {
            modelId: entry.modelId,
            capabilities: { streaming: "supported", toolCalling: "unknown" },
          },
        ],
      });
      assert.equal(JSON.stringify(endpoint).includes(entry.credential), false);
      const chat = service.createChat("user-native", {});
      const sent = service.sendMessage("user-native", chat.id, {
        operationId: `00000000-0000-4000-8000-00000000090${index}`,
        content: "Reply through your native protocol",
        endpointId: endpoint.id,
        modelId: entry.modelId,
      });
      const attempt = await service.waitForAttempt("user-native", sent.attempt.id);
      assert.equal(attempt.state, "completed");
      assert.equal(attempt.usage?.totalTokens, entry.tokens);
      const detail = service.getChat("user-native", chat.id);
      assert.equal(
        detail.messages.find((message) => message.role === "assistant")?.content,
        entry.expected,
      );
      assert.equal(JSON.stringify(detail).includes(entry.credential), false);
    }
    assert.equal(seen.length, 3);
    assert.equal(seen[0]?.path, "/v1/messages");
    assert.equal(seen[0]?.anthropicKey, "anthropic-key-native");
    assert.equal(seen[1]?.path, "/v1/responses");
    assert.equal(seen[1]?.authorization, "Bearer responses-key-native");
    assert.equal(
      seen[2]?.path,
      "/v1beta/models/gemini-test:streamGenerateContent?alt=sse",
    );
    assert.equal(seen[2]?.geminiKey, "gemini-key-native");
    assert.equal(JSON.stringify(seen).includes('"key"'), false);
  } finally {
    upstream.close();
    await once(upstream, "close").catch(() => undefined);
    db.close();
  }
});
