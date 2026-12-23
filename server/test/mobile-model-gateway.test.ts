import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type {
  JsonObject,
  ProtocolMessage,
  Request,
  Response,
  StreamCursor,
  StreamEvent,
  SuccessResponse,
  Welcome,
} from "@sovrel/mobile-contracts";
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
import {
  createMobileGatewayRuntime,
  type MobileGatewayRuntime,
} from "../src/mobile/gateway/runtime.js";
import type { GatewayNoiseEngine, GatewayNoiseHandshake } from "../src/mobile/gateway/noiseTransport.js";
import { registerMobileModelGateway } from "../src/mobile/models/index.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const NOW = 1_800_000_000_000;
const MASTER = Buffer.alloc(32, 0x52);
const USER_ID = "64b000000000000000000452";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const CREDENTIAL = "sk-test-452-never-sent";
const BASE_URL = "http://127.0.0.1:11435/v1";
const SYSTEM_PROMPT = "PRIVATE SYSTEM PROMPT FOR 452";

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_model_gateway_test");
  },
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

function uuidCounter(): () => string {
  let value = 1;
  return () => {
    const suffix = value.toString(16).padStart(12, "0");
    value += 1;
    return `00000000-0000-4000-8000-${suffix}`;
  };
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

function lastMessage<T extends ProtocolMessage>(
  messages: readonly ProtocolMessage[],
  type: T["type"],
): T {
  const message = [...messages].reverse().find((candidate) => candidate.type === type);
  assert.ok(message, `expected ${type}`);
  return message as T;
}

function findResponse(messages: readonly ProtocolMessage[], requestId: string): Response {
  const response = [...messages]
    .reverse()
    .find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === requestId,
    );
  assert.ok(response, `missing response for ${requestId}`);
  return response;
}

function success(response: Response): SuccessResponse {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response;
}

async function connect(
  runtime: MobileGatewayRuntime,
  grants: readonly string[],
): Promise<{
  readonly connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>;
  readonly messages: ProtocolMessage[];
  readonly auth: MobileAuthContext;
}> {
  const messages: ProtocolMessage[] = [];
  const auth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants,
  };
  const connection = runtime.createProtocolConnection({
    auth,
    send: async (message) => {
      messages.push(message);
    },
  });
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: "11111111-1111-4111-8111-111111111111",
    protocolVersions: [1],
    client: { platform: "android", appVersion: "1.0.0" },
  });
  const welcome = lastMessage<Welcome>(messages, "welcome");
  assert.equal(welcome.protocolVersion, 1);
  return { connection, messages, auth };
}

async function request(
  connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>,
  messages: readonly ProtocolMessage[],
  nextId: () => string,
  method: string,
  params: JsonObject,
  operationId?: string,
): Promise<Response> {
  const requestId = nextId();
  const message: Request = {
    v: 1,
    type: "request",
    requestId,
    method,
    params,
    ...(operationId ? { operationId } : {}),
  };
  await connection.receive(message);
  return findResponse(messages, requestId);
}

function streamEvents(
  messages: readonly ProtocolMessage[],
  subscriptionId: string,
): StreamEvent[] {
  return messages.filter(
    (message): message is StreamEvent =>
      message.type === "stream" && message.subscriptionId === subscriptionId,
  );
}

async function ack(
  connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>,
  subscriptionId: string,
  cursor: StreamCursor,
): Promise<void> {
  await connection.receive({
    v: 1,
    type: "stream.ack",
    subscriptionId,
    cursor,
  });
}

test("mobile model Gateway route uses real Windows chat service with a deterministic substitute", async () => {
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
  const firstWave = deferred();
  const secondWave = deferred();
  let cancelAbortObserved = false;
  const scripts: Array<(signal: AbortSignal) => AsyncIterable<CanonicalModelEvent>> = [
    async function* normalScript(signal) {
      yield { type: "response_started", upstreamRequestId: "local-substitute-1" };
      await firstWave.promise;
      signal.throwIfAborted();
      yield { type: "reasoning_delta", text: "Plan on Windows." };
      yield { type: "text_delta", text: "Hello " };
      await secondWave.promise;
      signal.throwIfAborted();
      yield { type: "text_delta", text: "world" };
      const usage = {
        inputTokens: 3,
        cachedInputTokens: null,
        outputTokens: 4,
        reasoningTokens: null,
        totalTokens: 7,
      };
      yield { type: "usage", usage };
      yield { type: "finish", reason: "stop", usage };
    },
    async function* cancelScript(signal) {
      yield { type: "response_started", upstreamRequestId: "local-substitute-2" };
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          cancelAbortObserved = true;
          resolve();
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            cancelAbortObserved = true;
            resolve();
          },
          { once: true },
        );
      });
      yield { type: "error", code: "canceled", phase: "stream", retryable: false };
    },
  ];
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
    streamChat(request) {
      providerCalls += 1;
      const script = scripts.shift();
      if (!script) throw new Error("unexpected provider call");
      return script(request.signal ?? new AbortController().signal);
    },
  };
  const chatService = new ModelChatService({
    store: new SqliteModelChatStore(database),
    endpointRepository,
    endpointService,
    adapter,
    now: () => NOW,
    newId: chatIdFactory(),
  });
  const endpoint = chatService.createEndpoint(USER_ID, {
    displayName: "Local substitute endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: BASE_URL,
    networkClass: "loopback",
    authMode: "bearer",
    credential: CREDENTIAL,
    models: [
      {
        modelId: "local-substitute",
        capabilities: {
          streaming: "supported",
          toolCalling: "unknown",
          imageInput: "unsupported",
        },
      },
    ],
  });
  chatService.createAssistant(USER_ID, {
    displayName: "Local substitute assistant",
    defaultEndpointId: endpoint.id,
    defaultModelId: "local-substitute",
    systemPrompt: SYSTEM_PROMPT,
  });

  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-test",
    enabled: true,
    now: () => NOW,
    noiseEngine: unusedNoiseEngine,
  });
  registerMobileModelGateway(runtime, {
    chatService,
    randomUUID: uuidCounter(),
  });

  const readOnly = runtime.registry.resolve({
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.read"],
  });
  assert.deepEqual(
    readOnly.capabilities
      .find((capability) => capability.id === "core.models")
      ?.methods.map((method) => method.name),
    ["models.catalog"],
  );
  assert.deepEqual(
    readOnly.capabilities.find((capability) => capability.id === "core.direct-chat")?.methods,
    [],
  );
  const chatOnly = runtime.registry.resolve({
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.chat"],
  });
  assert.equal(
    chatOnly.capabilities
      .find((capability) => capability.id === "core.models")
      ?.methods.some((method) => method.name === "models.catalog"),
    false,
  );
  assert.deepEqual(
    chatOnly.capabilities
      .find((capability) => capability.id === "core.direct-chat")
      ?.methods.map((method) => [method.name, method.safety]),
    [
      ["models.chat.cancel", "operation"],
      ["models.chat.create", "operation"],
      ["models.chat.follow", "stream"],
      ["models.chat.recover", "read"],
      ["models.chat.send", "operation"],
    ],
  );

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error("test substitute must not use outbound fetch");
  };
  try {
    const readOnlyConnection = await connect(runtime, ["models.read"]);
    const readOnlyIds = uuidCounter();
    const capabilities = success(
      await request(
        readOnlyConnection.connection,
        readOnlyConnection.messages,
        readOnlyIds,
        "capability.list",
        { pageSize: 32 },
      ),
    ).result as unknown as {
      capabilities: Array<{ id: string; methods: Array<{ name: string }> }>;
    };
    assert.deepEqual(
      capabilities.capabilities
        .find((capability) => capability.id === "core.direct-chat")
        ?.methods.map((method) => method.name),
      [],
    );
    const denied = await request(
      readOnlyConnection.connection,
      readOnlyConnection.messages,
      readOnlyIds,
      "models.chat.create",
      { assistantId: null },
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    );
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.error.code, "unsupported_capability");
    await readOnlyConnection.connection.close("test_done");

    const full = await connect(runtime, ["models.read", "models.chat"]);
    const ids = uuidCounter();
    const catalog = success(
      await request(full.connection, full.messages, ids, "models.catalog", {}),
    ).result as unknown as {
      models: Array<{
        key: string;
        endpointId: string;
        available: boolean;
        streaming: string;
        toolCalling: string;
        imageInput: string;
      }>;
      assistants: Array<{ defaultModelKey: string | null }>;
    };
    assert.equal(catalog.models[0]?.available, true);
    assert.equal(catalog.models[0]?.streaming, "supported");
    assert.equal(catalog.models[0]?.toolCalling, "unknown");
    assert.equal(catalog.models[0]?.imageInput, "unsupported");
    assert.equal(catalog.assistants[0]?.defaultModelKey, catalog.models[0]?.key);
    const catalogJson = JSON.stringify(catalog);
    for (const forbidden of [CREDENTIAL, BASE_URL, SYSTEM_PROMPT, "systemPrompt", "baseUrl", "credential"]) {
      assert.equal(catalogJson.includes(forbidden), false);
    }

    const chatCreated = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.create",
        { assistantId: null },
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      ),
    ).result as unknown as { resultRef?: { kind: string; id: string } };
    const chatId = chatCreated.resultRef?.id;
    assert.match(chatId ?? "", /^chat:v1:/);
    const sendParams = {
      chatId: chatId!,
      endpointId: endpoint.id,
      modelId: "local-substitute",
      assistantId: null,
      content: "Say hello",
    };
    const sendReceipt = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.send",
        sendParams,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      ),
    ).result as unknown as { state: string; resultRef?: { kind: string; id: string } };
    const attemptId = sendReceipt.resultRef?.id;
    assert.equal(sendReceipt.state, "accepted");
    assert.match(attemptId ?? "", /^ma:v1:/);
    const duplicateSend = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.send",
        sendParams,
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      ),
    ).result as unknown as { resultRef?: { id: string } };
    assert.equal(duplicateSend.resultRef?.id, attemptId);
    assert.equal(providerCalls, 1);

    const initial = success(
      await request(full.connection, full.messages, ids, "models.chat.recover", {
        chatId: chatId!,
        attemptId: attemptId!,
      }),
    ).result as unknown as {
      attempt: { cursor: { epoch: string; sequence: number } };
    };
    const followParams = {
      topic: "model.attempt",
      target: { kind: "model.conversation", id: chatId! },
      fromCursor: {
        streamId: attemptId!,
        epoch: initial.attempt.cursor.epoch,
        seq: initial.attempt.cursor.sequence,
      },
    };
    const follow = success(
      await request(full.connection, full.messages, ids, "models.chat.follow", followParams),
    ).result as unknown as { subscriptionId: string; mode: string };
    assert.equal(follow.mode, "replay_then_live");
    firstWave.resolve();
    await waitFor(
      () =>
        streamEvents(full.messages, follow.subscriptionId).filter(
          (message) => message.event.kind === "delta",
        ).length >= 2,
      "initial streamed events",
    );
    const initialDeltas = streamEvents(full.messages, follow.subscriptionId)
      .filter((message) => message.event.kind === "delta")
      .slice(0, 2);
    for (const message of initialDeltas) {
      if (message.event.kind === "delta") await ack(full.connection, follow.subscriptionId, message.event.cursor);
    }
    const lastInitial = initialDeltas.at(-1);
    assert.ok(lastInitial && lastInitial.event.kind === "delta");
    const lastCursor = lastInitial.event.cursor;
    await full.connection.close("phone_disconnected");
    assert.equal(providerCalls, 1);

    const reconnected = await connect(runtime, ["models.read", "models.chat"]);
    const reconnectIds = uuidCounter();
    const resume = success(
      await request(
        reconnected.connection,
        reconnected.messages,
        reconnectIds,
        "models.chat.follow",
        {
          topic: "model.attempt",
          target: { kind: "model.conversation", id: chatId! },
          fromCursor: {
            streamId: lastCursor.streamId,
            epoch: lastCursor.epoch,
            seq: lastCursor.seq,
          },
        },
      ),
    ).result as unknown as { subscriptionId: string; mode: string };
    assert.equal(resume.mode, "replay_then_live");
    secondWave.resolve();
    await chatService.waitForAttempt(USER_ID, attemptId!);
    await waitFor(
      () =>
        streamEvents(reconnected.messages, resume.subscriptionId).some(
          (message) => message.event.kind === "delta" && message.event.delta &&
            (message.event.delta as { type?: string }).type === "finish",
        ),
      "replayed terminal event",
    );
    const replayed = streamEvents(reconnected.messages, resume.subscriptionId)
      .filter((message) => message.event.kind === "delta")
      .map((message) => message.event.kind === "delta" ? message.event.delta : null) as Array<
        { type: string; delta?: string; state?: string; usage?: { totalTokens: number | null } }
      >;
    assert.deepEqual(
      replayed.map((event) => event.type),
      ["text_delta", "usage", "finish"],
    );
    assert.equal(replayed[0]?.delta, "world");
    assert.equal(replayed[2]?.state, "completed");
    assert.equal(replayed[2]?.usage?.totalTokens, 7);
    assert.equal(providerCalls, 1);

    const recovered = success(
      await request(reconnected.connection, reconnected.messages, reconnectIds, "models.chat.recover", {
        chatId: chatId!,
        attemptId: attemptId!,
      }),
    ).result as unknown as {
      messages: Array<{ role: string; content: string; reasoning: string }>;
      attempt: { state: string; cursor: { epoch: string; sequence: number }; usage: { totalTokens: number | null } };
    };
    assert.equal(recovered.attempt.state, "completed");
    assert.equal(recovered.attempt.usage.totalTokens, 7);
    assert.equal(recovered.messages.at(-1)?.content, "Hello world");
    assert.equal(recovered.messages.at(-1)?.reasoning, "Plan on Windows.");
    assert.equal(JSON.stringify(recovered).includes(CREDENTIAL), false);
    assert.equal(JSON.stringify(recovered).includes(BASE_URL), false);
    assert.equal(JSON.stringify(recovered).includes(SYSTEM_PROMPT), false);

    const resyncConnection = await connect(runtime, ["models.read", "models.chat"]);
    const resyncIds = uuidCounter();
    const resync = success(
      await request(
        resyncConnection.connection,
        resyncConnection.messages,
        resyncIds,
        "models.chat.follow",
        {
          topic: "model.attempt",
          target: { kind: "model.conversation", id: chatId! },
          fromCursor: { ...lastCursor, epoch: "stale-epoch" },
        },
      ),
    ).result as unknown as { subscriptionId: string };
    await waitFor(
      () =>
        streamEvents(resyncConnection.messages, resync.subscriptionId).some(
          (message) =>
            message.event.kind === "resync_required" &&
            message.event.reason === "epoch_changed",
        ),
      "cursor resync",
    );
    assert.equal(providerCalls, 1);
    await resyncConnection.connection.close("test_done");

    const cancelChat = success(
      await request(
        reconnected.connection,
        reconnected.messages,
        reconnectIds,
        "models.chat.create",
        { assistantId: null },
        "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      ),
    ).result as unknown as { resultRef?: { id: string } };
    const cancelAttemptReceipt = success(
      await request(
        reconnected.connection,
        reconnected.messages,
        reconnectIds,
        "models.chat.send",
        {
          chatId: cancelChat.resultRef!.id,
          endpointId: endpoint.id,
          modelId: "local-substitute",
          assistantId: null,
          content: "Wait for stop",
        },
        "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
      ),
    ).result as unknown as { resultRef?: { id: string } };
    const cancelAttemptId = cancelAttemptReceipt.resultRef!.id;
    assert.equal(providerCalls, 2);
    const cancelInitial = success(
      await request(reconnected.connection, reconnected.messages, reconnectIds, "models.chat.recover", {
        chatId: cancelChat.resultRef!.id,
        attemptId: cancelAttemptId,
      }),
    ).result as unknown as {
      attempt: { cursor: { epoch: string; sequence: number } };
    };
    const cancelFollow = success(
      await request(
        reconnected.connection,
        reconnected.messages,
        reconnectIds,
        "models.chat.follow",
        {
          topic: "model.attempt",
          target: { kind: "model.conversation", id: cancelChat.resultRef!.id },
          fromCursor: {
            streamId: cancelAttemptId,
            epoch: cancelInitial.attempt.cursor.epoch,
            seq: cancelInitial.attempt.cursor.sequence,
          },
        },
      ),
    ).result as unknown as { subscriptionId: string };
    const cancelReceipt = success(
      await request(
        reconnected.connection,
        reconnected.messages,
        reconnectIds,
        "models.chat.cancel",
        { chatId: cancelChat.resultRef!.id, attemptId: cancelAttemptId },
        "ffffffff-ffff-4fff-8fff-ffffffffffff",
      ),
    ).result as unknown as { state: string };
    assert.equal(cancelReceipt.state, "completed");
    await waitFor(
      () =>
        streamEvents(reconnected.messages, cancelFollow.subscriptionId).some(
          (message) =>
            message.event.kind === "delta" &&
            (message.event.delta as { type?: string }).type === "finish",
        ),
      "cancel terminal event",
    );
    await chatService.waitForAttempt(USER_ID, cancelAttemptId);
    assert.equal(cancelAbortObserved, true);
    assert.equal(providerCalls, 2);
    const cancelSnapshot = success(
      await request(reconnected.connection, reconnected.messages, reconnectIds, "models.chat.recover", {
        chatId: cancelChat.resultRef!.id,
        attemptId: cancelAttemptId,
      }),
    ).result as unknown as {
      attempt: { state: string; cancelRequested: boolean; errorCode: string | null };
    };
    assert.equal(cancelSnapshot.attempt.cancelRequested, true);
    assert.ok(
      cancelSnapshot.attempt.state === "canceled" ||
        cancelSnapshot.attempt.state === "outcome_unknown",
    );
    assert.equal(fetchCalls, 0);
    await reconnected.connection.close("test_done");
  } finally {
    globalThis.fetch = originalFetch;
    await runtime.close();
    database.close();
  }
});
