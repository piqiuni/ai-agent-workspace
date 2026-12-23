import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository.js";
import type { DirectModelAdapter } from "../src/modelGateway/chat/modelAdapter.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import { ModelChatService } from "../src/modelGateway/chat/service.js";
import { SqliteModelChatStore } from "../src/modelGateway/chat/sqliteStore.js";
import type {
  CanonicalModelEvent,
  ModelDiscoveryResult,
} from "../src/modelGateway/providers/openaiCompatibleTypes.js";
import { ModelEndpointService } from "../src/modelGateway/service.js";
import { MobileModelDomainError } from "../src/mobile/models/errors.js";
import { InMemoryMobileModelPromptStore } from "../src/mobile/models/promptStore.js";
import { createMobileModelReadModel } from "../src/mobile/models/readModel.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const NOW = 1_800_000_000_000;
const MASTER = Buffer.alloc(32, 0x52);
const USER_ID = "64b000000000000000000452";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const AUTH: MobileAuthContext = {
  userId: USER_ID,
  deviceId: DEVICE_ID,
  grantRevision: "1",
  grants: ["models.read", "models.chat"],
};

interface Deferred {
  readonly promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function chatIdFactory(): (kind: "assistant" | "chat" | "message" | "attempt") => string {
  let value = 1;
  return (kind) => {
    const prefix = { assistant: "as:v1:", chat: "chat:v1:", message: "msg:v1:", attempt: "ma:v1:" }[
      kind
    ];
    const suffix = value.toString(16).padStart(12, "0");
    value += 1;
    return `${prefix}00000000-0000-4000-8000-${suffix}`;
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

function setup(maxTrackedStreams: number, maxSubscribersPerStream = 4) {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('${USER_ID}', 'owner');
  `);
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const endpointRepository = new SqliteModelEndpointRepository(database);
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: () => MASTER,
    now: () => NOW,
  });
  const gates: Deferred[] = [];
  const discovery: ModelDiscoveryResult = {
    models: [],
    source: "manual_fallback",
    warningCode: "models_endpoint_unavailable",
    observedAt: NOW,
  };
  let providerCalls = 0;
  const adapter: DirectModelAdapter = {
    async listModels() {
      return discovery;
    },
    async *streamChat(signalRequest): AsyncIterable<CanonicalModelEvent> {
      providerCalls += 1;
      const gate = deferred();
      gates.push(gate);
      yield { type: "response_started", upstreamRequestId: `sub-${providerCalls}` };
      await gate.promise;
      signalRequest.signal?.throwIfAborted();
      yield { type: "text_delta", text: "done" };
      yield {
        type: "finish",
        reason: "stop",
        usage: {
          inputTokens: 1,
          cachedInputTokens: null,
          outputTokens: 1,
          reasoningTokens: null,
          totalTokens: 2,
        },
      };
    },
  };
  const service = new ModelChatService({
    store: new SqliteModelChatStore(database),
    endpointRepository,
    endpointService,
    adapter,
    now: () => NOW,
    newId: chatIdFactory(),
  });
  const endpoint = service.createEndpoint(USER_ID, {
    displayName: "Limits endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:1/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "limits-model",
        capabilities: {
          streaming: "supported",
          toolCalling: "unsupported",
          imageInput: "unsupported",
        },
      },
    ],
  });
  const readModel = createMobileModelReadModel(service, {
    maxTrackedStreams,
    maxSubscribersPerStream,
    randomUUID: () => "epoch-00000000-0000-4000-8000-000000000000",
  });
  return {
    database,
    service,
    endpoint,
    readModel,
    gates,
    providerCalls: () => providerCalls,
    dispose() {
      readModel.dispose();
      database.close();
    },
  };
}

async function createAttempt(
  harness: ReturnType<typeof setup>,
  value: number,
): Promise<{ chatId: string; attemptId: string }> {
  const chat = harness.service.createChat(USER_ID, {});
  const promptId = `cccccccc-cccc-4ccc-8ccc-${value.toString(16).padStart(12, "0")}`;
  await harness.readModel.appendPromptChunk(
    { promptId, index: 0, totalChunks: 1, content: `prompt-${value}` },
    AUTH,
    new AbortController().signal,
  );
  const sent = await harness.readModel.send(
    {
      operationId: `dddddddd-dddd-4ddd-8ddd-${value.toString(16).padStart(12, "0")}`,
      chatId: chat.id,
      endpointId: harness.endpoint.id,
      modelId: "limits-model",
      assistantId: null,
      promptId,
    },
    AUTH,
    new AbortController().signal,
  );
  await waitFor(
    () => harness.service.getAttempt(USER_ID, chat.id, sent.attemptId).state === "in_flight",
    "attempt in_flight",
  );
  return sent;
}

test('maxTrackedStreams refuses a new active stream before dispatch and evicts completed streams', async () => {
  const harness = setup(2);
  try {
    const first = await createAttempt(harness, 1);
    await waitFor(() => harness.providerCalls() === 1, "first provider call");
    const second = await createAttempt(harness, 2);
    await waitFor(() => harness.providerCalls() === 2, "second provider call");
    assert.equal(harness.readModel.trackedStreamCount, 2);
    assert.equal(harness.providerCalls(), 2);

    const thirdChat = harness.service.createChat(USER_ID, {});
    const thirdPrompt = "cccccccc-cccc-4ccc-8ccc-cccccccc0003";
    await harness.readModel.appendPromptChunk(
      { promptId: thirdPrompt, index: 0, totalChunks: 1, content: "prompt-3" },
      AUTH,
      new AbortController().signal,
    );
    await assert.rejects(
      harness.readModel.send(
        {
          operationId: "dddddddd-dddd-4ddd-8ddd-dddddddd0003",
          chatId: thirdChat.id,
          endpointId: harness.endpoint.id,
          modelId: "limits-model",
          assistantId: null,
          promptId: thirdPrompt,
        },
        AUTH,
        new AbortController().signal,
      ),
      (error: unknown) =>
        error instanceof MobileModelDomainError && error.code === "stream_capacity",
    );
    assert.equal(harness.providerCalls(), 2);
    assert.equal(harness.service.getChat(USER_ID, thirdChat.id).attempts.length, 0);

    harness.gates[0]?.resolve();
    await harness.service.waitForAttempt(USER_ID, first.attemptId);
    assert.equal(harness.readModel.trackedStreamCount, 2);

    const third = await harness.readModel.send(
      {
        operationId: "dddddddd-dddd-4ddd-8ddd-dddddddd0003",
        chatId: thirdChat.id,
        endpointId: harness.endpoint.id,
        modelId: "limits-model",
        assistantId: null,
        promptId: thirdPrompt,
      },
      AUTH,
      new AbortController().signal,
    );
    assert.ok(third.attemptId);
    await waitFor(() => harness.providerCalls() === 3, "third provider call");
    assert.equal(harness.readModel.trackedStreamCount, 2);
    assert.equal(harness.providerCalls(), 3);
    harness.gates[1]?.resolve();
    harness.gates[2]?.resolve();
    await harness.service.waitForAttempt(USER_ID, second.attemptId);
    await harness.service.waitForAttempt(USER_ID, third.attemptId);
  } finally {
    harness.dispose();
  }
});

test('per-stream listener reservations are explicitly bounded and released', async () => {
  const harness = setup(1, 1);
  try {
    const attempt = await createAttempt(harness, 1);
    await waitFor(() => harness.gates.length === 1, "listener test provider call");
    const page = await harness.readModel.recover(
      { chatId: attempt.chatId, attemptId: attempt.attemptId },
      AUTH,
      new AbortController().signal,
    );
    const params = {
      topic: "model.attempt",
      target: { kind: "model.conversation", id: attempt.chatId },
      fromCursor: {
        streamId: attempt.attemptId,
        epoch: page.attempt.cursor.epoch,
        seq: page.attempt.cursor.sequence,
      },
    };
    const lease = await harness.readModel.openStream(
      params,
      AUTH,
      new AbortController().signal,
    );
    assert.equal(harness.readModel.activeListenerCount, 1);
    await assert.rejects(
      harness.readModel.openStream(params, AUTH, new AbortController().signal),
      (error: unknown) =>
        error instanceof MobileModelDomainError && error.code === "stream_listeners",
    );
    const unsubscribe = lease.subscribe(() => undefined);
    unsubscribe();
    assert.equal(harness.readModel.activeListenerCount, 0);
    const replacement = await harness.readModel.openStream(
      params,
      AUTH,
      new AbortController().signal,
    );
    const release = replacement.subscribe(() => undefined);
    release();
    harness.gates[0]?.resolve();
    await harness.service.waitForAttempt(USER_ID, attempt.attemptId);
  } finally {
    harness.dispose();
  }
});

test('prompt staging bounds count, rejects conflicts, and expires deterministically', () => {
  let now = 1_000;
  const store = new InMemoryMobileModelPromptStore({
    now: () => now,
    maxPromptsPerUser: 1,
    ttlMs: 100,
  });
  store.append(USER_ID, {
    promptId: "prompt-1",
    index: 0,
    totalChunks: 2,
    content: "a",
  });
  assert.throws(
    () =>
      store.append(USER_ID, {
        promptId: "prompt-2",
        index: 0,
        totalChunks: 1,
        content: "b",
      }),
    (error: unknown) =>
      error instanceof MobileModelDomainError && error.code === "prompt_capacity",
  );
  assert.throws(
    () => store.assemble(USER_ID, "prompt-1"),
    (error: unknown) =>
      error instanceof MobileModelDomainError && error.code === "prompt_invalid",
  );
  store.append(USER_ID, {
    promptId: "prompt-1",
    index: 1,
    totalChunks: 2,
    content: "b",
  });
  assert.equal(store.assemble(USER_ID, "prompt-1"), "ab");
  assert.throws(
    () =>
      store.append(USER_ID, {
        promptId: "prompt-1",
        index: 0,
        totalChunks: 2,
        content: "changed",
      }),
    (error: unknown) =>
      error instanceof MobileModelDomainError && error.code === "prompt_conflict",
  );
  now += 101;
  store.append(USER_ID, {
    promptId: "prompt-2",
    index: 0,
    totalChunks: 1,
    content: "expired-replacement",
  });
  assert.equal(store.assemble(USER_ID, "prompt-2"), "expired-replacement");
  store.dispose();
});
