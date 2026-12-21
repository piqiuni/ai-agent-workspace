import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import { ModelChatError } from "../src/modelGateway/chat/errors.js";
import { ModelChatService } from "../src/modelGateway/chat/service.js";
import { SqliteModelChatStore } from "../src/modelGateway/chat/sqliteStore.js";
import type { DirectModelAdapter } from "../src/modelGateway/chat/modelAdapter.js";
import { ModelEndpointService } from "../src/modelGateway/service.js";
import {
  MAX_MODEL_ATTEMPT_EVENTS,
  MAX_MODEL_ATTEMPT_STREAM_EVENTS,
} from "../src/modelGateway/chat/events.js";
import type {
  CanonicalChatRequest,
  CanonicalModelEvent,
} from "../src/modelGateway/providers/openaiCompatibleTypes.js";

const MASTER = Buffer.alloc(32, 0x51);

interface AdapterMode {
  kind: "success" | "upstream-error" | "wait-for-cancel";
}

class FakeAdapter implements DirectModelAdapter {
  calls = 0;
  requests: CanonicalChatRequest[] = [];
  mode: AdapterMode = { kind: "success" };

  async *streamChat(request: CanonicalChatRequest): AsyncIterable<CanonicalModelEvent> {
    this.calls += 1;
    this.requests.push(request);
    yield { type: "response_started", upstreamRequestId: "upstream-1" };
    yield { type: "text_delta", text: "Hello " };
    yield { type: "text_delta", text: "world" };
    if (this.mode.kind === "upstream-error") {
      yield { type: "error", code: "upstream_failed", phase: "stream", retryable: false };
      return;
    }
    if (this.mode.kind === "wait-for-cancel") {
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted) resolve();
        else request.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "error", code: "canceled", phase: "stream", retryable: false };
      return;
    }
    yield {
      type: "usage",
      usage: {
        inputTokens: 3,
        cachedInputTokens: null,
        outputTokens: 2,
        reasoningTokens: null,
        totalTokens: 5,
      },
    };
    yield {
      type: "finish",
      reason: "stop",
      usage: {
        inputTokens: 3,
        cachedInputTokens: null,
        outputTokens: 2,
        reasoningTokens: null,
        totalTokens: 5,
      },
    };
  }

  async listModels() {
    return {
      models: [],
      source: "manual_fallback" as const,
      warningCode: "models_endpoint_unavailable" as const,
      observedAt: 1,
    };
  }
}

function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('user-a', 'a'), ('user-b', 'b');
  `);
  ensureModelGatewaySchema(db);
  ensureModelGatewayChatSchema(db);
  const endpointRepository = new SqliteModelEndpointRepository(db);
  let counter = 0;
  let clock = 1_000;
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: () => MASTER,
    now: () => ++clock,
    newEndpointId: () => `me:v1:00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`,
  });
  const store = new SqliteModelChatStore(db);
  const adapter = new FakeAdapter();
  let id = 0;
  const service = new ModelChatService({
    store,
    endpointRepository,
    endpointService,
    adapter,
    now: () => ++clock,
    newId: (kind) => {
      id += 1;
      const prefix = {
        assistant: "as:v1:",
        chat: "chat:v1:",
        message: "msg:v1:",
        attempt: "ma:v1:",
      }[kind];
      return `${prefix}00000000-0000-4000-8000-${id.toString(16).padStart(12, "0")}`;
    },
  });
  return { db, endpointRepository, endpointService, store, adapter, service };
}

function addEndpoint(ctx: ReturnType<typeof setup>, userId = "user-a") {
  return ctx.endpointService.createEndpoint(userId, {
    displayName: "Local model",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "model-a",
        capabilities: { streaming: "supported", toolCalling: "unsupported" },
      },
    ],
  });
}

function uuid(number: number): string {
  return `00000000-0000-4000-8000-${number.toString(16).padStart(12, "0")}`;
}

function seedStreamEvents(
  ctx: ReturnType<typeof setup>,
  attemptId: string,
  count: number,
  delta = "stream-payload",
): void {
  const insert = ctx.db.prepare(
    `INSERT INTO model_gateway_attempt_events
     (user_id, attempt_id, seq, event_type, data_json, created_at)
     VALUES (?, ?, ?, 'text_delta', ?, ?)`,
  );
  ctx.db.exec("BEGIN IMMEDIATE");
  try {
    for (let seq = 1; seq <= count; seq += 1) {
      insert.run("user-a", attemptId, seq, JSON.stringify({ delta }), 10_000 + seq);
    }
    ctx.db.exec("COMMIT");
  } catch (error) {
    ctx.db.exec("ROLLBACK");
    throw error;
  }
}

test("Direct Chat persists one immutable attempt and deduplicates operation IDs", async () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const assistant = ctx.service.createAssistant("user-a", {
      displayName: "Archivist",
      defaultEndpointId: endpoint.id,
      defaultModelId: "model-a",
      systemPrompt: "Be concise.",
    });
    const chat = ctx.service.createChat("user-a", { assistantId: assistant.id });
    const input = {
      operationId: uuid(1),
      content: "Explain the design",
      endpointId: endpoint.id,
      modelId: "model-a",
      assistantId: assistant.id,
    };
    const result = ctx.service.sendMessage("user-a", chat.id, input);
    assert.equal(result.deduplicated, false);
    assert.equal(ctx.adapter.calls, 1);
    const settled = await ctx.service.waitForAttempt("user-a", result.attempt.id);
    assert.equal(settled.state, "completed");
    assert.equal(settled.finishReason, "stop");
    assert.equal(settled.usage?.totalTokens, 5);
    const snapshot = ctx.service.getChat("user-a", chat.id);
    assert.equal(snapshot.messages.find((m) => m.role === "assistant")?.content, "Hello world");
    assert.equal(snapshot.chat.title, "Explain the design");
    assert.equal(ctx.adapter.requests[0]?.messages[0]?.role, "system");
    assert.equal(ctx.adapter.requests[0]?.messages[1]?.content, "Explain the design");

    const duplicate = ctx.service.sendMessage("user-a", chat.id, input);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.attempt.id, result.attempt.id);
    assert.equal(ctx.adapter.calls, 1);
    assert.throws(
      () => ctx.service.sendMessage("user-a", chat.id, { ...input, content: "Changed" }),
      (error: unknown) => error instanceof ModelChatError && error.code === "operation_payload_conflict",
    );
    const events = ctx.service.listEventsAfter("user-a", chat.id, result.attempt.id, 0);
    assert.deepEqual(
      events.map((event) => event.type),
      ["text_delta", "text_delta", "usage", "attempt_end"],
    );
    assert.equal(events.at(-1)?.data.state, "completed");
  } finally {
    ctx.db.close();
  }
});

test("upstream failure is not retried and a new explicit operation creates a new attempt", async () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const chat = ctx.service.createChat("user-a", {});
    ctx.adapter.mode = { kind: "upstream-error" };
    const first = ctx.service.sendMessage("user-a", chat.id, {
      operationId: uuid(2),
      content: "First",
      endpointId: endpoint.id,
      modelId: "model-a",
    });
    const failed = await ctx.service.waitForAttempt("user-a", first.attempt.id);
    assert.equal(failed.state, "failed_upstream");
    assert.equal(failed.errorCode, "upstream_failed");
    assert.equal(ctx.adapter.calls, 1);
    assert.equal(ctx.service.getChat("user-a", chat.id).messages.find((m) => m.role === "assistant")?.content, "Hello world");

    ctx.adapter.mode = { kind: "success" };
    const second = ctx.service.sendMessage("user-a", chat.id, {
      operationId: uuid(3),
      content: "Second",
      endpointId: endpoint.id,
      modelId: "model-a",
    });
    assert.notEqual(second.attempt.id, first.attempt.id);
    assert.equal((await ctx.service.waitForAttempt("user-a", second.attempt.id)).state, "completed");
    assert.equal(ctx.adapter.calls, 2);
  } finally {
    ctx.db.close();
  }
});

test("in-flight cancel aborts once and records outcome_unknown without replay", async () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const chat = ctx.service.createChat("user-a", {});
    ctx.adapter.mode = { kind: "wait-for-cancel" };
    const sent = ctx.service.sendMessage("user-a", chat.id, {
      operationId: uuid(4),
      content: "Wait",
      endpointId: endpoint.id,
      modelId: "model-a",
    });
    const cancelling = ctx.service.cancelAttempt("user-a", chat.id, sent.attempt.id);
    assert.equal(cancelling.cancelRequested, true);
    const settled = await ctx.service.waitForAttempt("user-a", sent.attempt.id);
    assert.equal(settled.state, "outcome_unknown");
    assert.equal(settled.errorCode, "cancel_unconfirmed");
    assert.equal(ctx.adapter.calls, 1);
    assert.equal(
      ctx.service.listEventsAfter("user-a", chat.id, sent.attempt.id, 0).at(-1)?.data.errorCode,
      "cancel_unconfirmed",
    );
  } finally {
    ctx.db.close();
  }
});

test("a chat allows one active attempt at a time", async () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const chat = ctx.service.createChat("user-a", {});
    ctx.adapter.mode = { kind: "wait-for-cancel" };
    const first = ctx.service.sendMessage("user-a", chat.id, {
      operationId: uuid(5),
      content: "First",
      endpointId: endpoint.id,
      modelId: "model-a",
    });
    assert.throws(
      () =>
        ctx.service.sendMessage("user-a", chat.id, {
          operationId: uuid(6),
          content: "Second",
          endpointId: endpoint.id,
          modelId: "model-a",
        }),
      (error: unknown) => error instanceof ModelChatError && error.code === "chat_busy",
    );
    ctx.service.cancelAttempt("user-a", chat.id, first.attempt.id);
    assert.equal((await ctx.service.waitForAttempt("user-a", first.attempt.id)).state, "outcome_unknown");
  } finally {
    ctx.db.close();
  }
});

test("public projection omits endpoint URLs, credentials, masks and assistant prompts", () => {
  const ctx = setup();
  try {
    const endpoint = ctx.endpointService.createEndpoint("user-a", {
      displayName: "Remote",
      protocol: "openai-compatible-chat",
      baseUrl: "https://models.example.com/v1",
      networkClass: "public-https",
      authMode: "bearer",
      credential: "sk-secret-value-1234",
      models: [{ modelId: "m", capabilities: { streaming: "supported" } }],
    });
    ctx.service.createAssistant("user-a", {
      displayName: "Private assistant",
      defaultEndpointId: endpoint.id,
      defaultModelId: "m",
      systemPrompt: "PRIVATE SYSTEM PROMPT",
    });
    const projection = ctx.service.listPublicProjection("user-a");
    const text = JSON.stringify(projection);
    assert.equal(text.includes("models.example.com"), false);
    assert.equal(text.includes("sk-secret"), false);
    assert.equal(text.includes("••••"), false);
    assert.equal(text.includes("PRIVATE SYSTEM PROMPT"), false);
    assert.equal(projection.endpoints[0]?.id, endpoint.id);
    assert.equal(projection.assistants[0]?.displayName, "Private assistant");
    const ownerText = JSON.stringify(ctx.service.listEndpoints("user-a"));
    assert.equal(ownerText.includes("sk-secret"), false);
    assert.equal(ownerText.includes("••••1234"), true);
  } finally {
    ctx.db.close();
  }
});

test("streaming capability unknown is rejected instead of guessed", () => {
  const ctx = setup();
  try {
    const endpoint = ctx.endpointService.createEndpoint("user-a", {
      displayName: "Unknown",
      protocol: "openai-compatible-chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      networkClass: "loopback",
      authMode: "none",
      models: [{ modelId: "m", capabilities: {} }],
    });
    const chat = ctx.service.createChat("user-a", {});
    assert.throws(
      () =>
        ctx.service.sendMessage("user-a", chat.id, {
          operationId: uuid(7),
          content: "Hi",
          endpointId: endpoint.id,
          modelId: "m",
        }),
      (error: unknown) => error instanceof ModelChatError && error.code === "streaming_unsupported",
    );
    assert.equal(ctx.adapter.calls, 0);
  } finally {
    ctx.db.close();
  }
});

test("restart recovery marks interrupted attempts unknown and appends a terminal event", () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const chat = ctx.service.createChat("user-a", {});
    const now = 9_000;
    ctx.store.createExchange({
      userId: "user-a",
      chatId: chat.id,
      userMessage: {
        id: "msg:v1:00000000-0000-4000-8000-000000000101",
        chatId: chat.id,
        role: "user",
        content: "Interrupted",
        attemptId: "ma:v1:00000000-0000-4000-8000-000000000102",
        operationId: uuid(8),
        createdAt: now,
      },
      assistantMessage: {
        id: "msg:v1:00000000-0000-4000-8000-000000000103",
        chatId: chat.id,
        role: "assistant",
        content: "partial",
        attemptId: "ma:v1:00000000-0000-4000-8000-000000000102",
        operationId: uuid(8),
        createdAt: now + 1,
      },
      attempt: {
        userId: "user-a",
        id: "ma:v1:00000000-0000-4000-8000-000000000102",
        chatId: chat.id,
        userMessageId: "msg:v1:00000000-0000-4000-8000-000000000101",
        assistantMessageId: "msg:v1:00000000-0000-4000-8000-000000000103",
        operationId: uuid(8),
        requestHash: "hash",
        assistant: {
          assistantId: null,
          revision: null,
          displayName: null,
          systemPrompt: "",
          temperature: null,
          maxOutputTokens: null,
        },
        endpointId: endpoint.id,
        modelId: "model-a",
        endpointRevision: endpoint.revision,
        credentialRevision: null,
        state: "in_flight",
        finishReason: null,
        errorCode: null,
        errorPhase: null,
        usage: null,
        cancelRequested: false,
        createdAt: now,
        startedAt: now,
        settledAt: null,
      },
      nextChatTitle: null,
    });
    const recovered = new ModelChatService({
      store: ctx.store,
      endpointRepository: ctx.endpointRepository,
      endpointService: ctx.endpointService,
      adapter: ctx.adapter,
      now: () => now + 10,
    });
    assert.equal(recovered.getAttempt("user-a", chat.id, "ma:v1:00000000-0000-4000-8000-000000000102").state, "outcome_unknown");
    const events = recovered.listEventsAfter("user-a", chat.id, "ma:v1:00000000-0000-4000-8000-000000000102", 0);
    assert.equal(events.at(-1)?.type, "attempt_end");
    assert.equal(events.at(-1)?.data.errorCode, "gateway_restarted");
    assert.equal(ctx.adapter.calls, 0);
  } finally {
    ctx.db.close();
  }
});

test("terminal settlement remains available after the exact stream-event cap", () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const chat = ctx.service.createChat("user-a", {});
    const now = 9_000;
    const attemptId = "ma:v1:00000000-0000-4000-8000-000000000201";
    ctx.store.createExchange({
      userId: "user-a",
      chatId: chat.id,
      userMessage: {
        id: "msg:v1:00000000-0000-4000-8000-000000000202",
        chatId: chat.id,
        role: "user",
        content: "Fill the stream",
        attemptId,
        operationId: uuid(20),
        createdAt: now,
      },
      assistantMessage: {
        id: "msg:v1:00000000-0000-4000-8000-000000000203",
        chatId: chat.id,
        role: "assistant",
        content: "partial",
        attemptId,
        operationId: uuid(20),
        createdAt: now + 1,
      },
      attempt: {
        userId: "user-a",
        id: attemptId,
        chatId: chat.id,
        userMessageId: "msg:v1:00000000-0000-4000-8000-000000000202",
        assistantMessageId: "msg:v1:00000000-0000-4000-8000-000000000203",
        operationId: uuid(20),
        requestHash: "hash",
        assistant: {
          assistantId: null,
          revision: null,
          displayName: null,
          systemPrompt: "",
          temperature: null,
          maxOutputTokens: null,
        },
        endpointId: endpoint.id,
        modelId: "model-a",
        endpointRevision: endpoint.revision,
        credentialRevision: null,
        state: "in_flight",
        finishReason: null,
        errorCode: null,
        errorPhase: null,
        usage: null,
        cancelRequested: false,
        createdAt: now,
        startedAt: now,
        settledAt: null,
      },
      nextChatTitle: null,
    });
    seedStreamEvents(ctx, attemptId, MAX_MODEL_ATTEMPT_STREAM_EVENTS);

    assert.throws(
      () => ctx.store.appendTextDelta("user-a", attemptId, "overflow-payload", now + 30_001),
      /Attempt event limit exceeded/,
    );
    assert.equal(
      ctx.service.getChat("user-a", chat.id).messages.find((message) => message.role === "assistant")
        ?.content,
      "partial",
    );
    assert.equal(ctx.store.getAttempt("user-a", attemptId)?.state, "in_flight");

    const settled = ctx.store.settleAttempt("user-a", attemptId, {
      state: "completed",
      finishReason: "stop",
      errorCode: null,
      errorPhase: null,
      usage: null,
      settledAt: now + 30_002,
    });
    assert.equal(settled.attempt.state, "completed");
    assert.equal(settled.event.seq, MAX_MODEL_ATTEMPT_EVENTS);
    assert.equal(settled.event.type, "attempt_end");
    assert.deepEqual(settled.event.data, {
      state: "completed",
      finishReason: "stop",
      errorCode: null,
      errorPhase: null,
    });
    assert.equal(JSON.stringify(settled.event.data).includes("stream-payload"), false);
    assert.equal(JSON.stringify(settled.event.data).includes("overflow-payload"), false);
    const events = ctx.store.listEventsAfter("user-a", attemptId, 0);
    assert.equal(events.length, MAX_MODEL_ATTEMPT_EVENTS);
    assert.equal(events.at(-1)?.type, "attempt_end");
  } finally {
    ctx.db.close();
  }
});

test("restart recovery settles a cap-exhausted attempt once and stays idempotent", () => {
  const ctx = setup();
  try {
    const endpoint = addEndpoint(ctx);
    const chat = ctx.service.createChat("user-a", {});
    const now = 9_000;
    const attemptId = "ma:v1:00000000-0000-4000-8000-000000000211";
    ctx.store.createExchange({
      userId: "user-a",
      chatId: chat.id,
      userMessage: {
        id: "msg:v1:00000000-0000-4000-8000-000000000212",
        chatId: chat.id,
        role: "user",
        content: "Interrupted at cap",
        attemptId,
        operationId: uuid(21),
        createdAt: now,
      },
      assistantMessage: {
        id: "msg:v1:00000000-0000-4000-8000-000000000213",
        chatId: chat.id,
        role: "assistant",
        content: "partial",
        attemptId,
        operationId: uuid(21),
        createdAt: now + 1,
      },
      attempt: {
        userId: "user-a",
        id: attemptId,
        chatId: chat.id,
        userMessageId: "msg:v1:00000000-0000-4000-8000-000000000212",
        assistantMessageId: "msg:v1:00000000-0000-4000-8000-000000000213",
        operationId: uuid(21),
        requestHash: "hash",
        assistant: {
          assistantId: null,
          revision: null,
          displayName: null,
          systemPrompt: "",
          temperature: null,
          maxOutputTokens: null,
        },
        endpointId: endpoint.id,
        modelId: "model-a",
        endpointRevision: endpoint.revision,
        credentialRevision: null,
        state: "in_flight",
        finishReason: null,
        errorCode: null,
        errorPhase: null,
        usage: null,
        cancelRequested: false,
        createdAt: now,
        startedAt: now,
        settledAt: null,
      },
      nextChatTitle: null,
    });
    seedStreamEvents(ctx, attemptId, MAX_MODEL_ATTEMPT_STREAM_EVENTS, "private-stream");

    const recovered = new ModelChatService({
      store: ctx.store,
      endpointRepository: ctx.endpointRepository,
      endpointService: ctx.endpointService,
      adapter: ctx.adapter,
      now: () => now + 30_000,
    });
    assert.equal(recovered.getAttempt("user-a", chat.id, attemptId).state, "outcome_unknown");
    const firstEvents = recovered.listEventsAfter("user-a", chat.id, attemptId, 0);
    assert.equal(firstEvents.length, MAX_MODEL_ATTEMPT_EVENTS);
    assert.equal(firstEvents.at(-1)?.seq, MAX_MODEL_ATTEMPT_EVENTS);
    assert.equal(firstEvents.at(-1)?.data.errorCode, "gateway_restarted");
    assert.equal(JSON.stringify(firstEvents.at(-1)?.data).includes("private-stream"), false);

    const recoveredAgain = new ModelChatService({
      store: ctx.store,
      endpointRepository: ctx.endpointRepository,
      endpointService: ctx.endpointService,
      adapter: ctx.adapter,
      now: () => now + 30_001,
    });
    assert.equal(recoveredAgain.getAttempt("user-a", chat.id, attemptId).state, "outcome_unknown");
    const secondEvents = recoveredAgain.listEventsAfter("user-a", chat.id, attemptId, 0);
    assert.equal(secondEvents.length, MAX_MODEL_ATTEMPT_EVENTS);
    assert.equal(secondEvents.filter((event) => event.type === "attempt_end").length, 1);
    assert.equal(ctx.adapter.calls, 0);
  } finally {
    ctx.db.close();
  }
});

test("appendEvent cannot bypass settlement for a terminal receipt", () => {
  const ctx = setup();
  try {
    const writeTerminal = () =>
      ctx.store.appendEvent(
        "user-a",
        "ma:v1:00000000-0000-4000-8000-000000000221",
        // @ts-expect-error attempt_end may only be written by settleAttempt.
        "attempt_end",
        { state: "completed" },
        9_000,
      );
    assert.throws(writeTerminal, /Terminal attempt events must use settleAttempt/);
  } finally {
    ctx.db.close();
  }
});
