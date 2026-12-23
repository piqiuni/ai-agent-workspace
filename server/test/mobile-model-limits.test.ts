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
import type { MobileResourceAuthorizer } from "../src/mobile/identity/repository.js";
import { MobileModelDomainError } from "../src/mobile/models/errors.js";
import {
  MOBILE_MODEL_CHUNK_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHARS,
  MOBILE_MODEL_PROMPT_MAX_CHUNKS,
  splitModelText,
} from "../src/mobile/models/limits.js";
import { InMemoryMobileModelPromptStore } from "../src/mobile/models/promptStore.js";
import { createMobileModelReadModel } from "../src/mobile/models/readModel.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";
import { MobileProtocolError } from "../src/mobile/protocol/errors.js";

const NOW = 1_800_000_000_000;
const MASTER = Buffer.alloc(32, 0x52);
const USER_ID = "64b000000000000000000452";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const GATEWAY_ID = "gw:v1:11111111-1111-4111-8111-111111111111";
const AUTH: MobileAuthContext = {
  userId: USER_ID,
  deviceId: DEVICE_ID,
  grantRevision: "1",
  grants: ["models.read", "models.chat"],
  grantScopes: [
    {
      capability: "models.read",
      resource: { kind: "gateway", id: GATEWAY_ID },
      constraints: { readOnly: true },
    },
    {
      capability: "models.chat",
      resource: { kind: "gateway", id: GATEWAY_ID },
      constraints: {},
    },
  ],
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

function setup(
  maxTrackedStreams: number,
  maxSubscribersPerStream = 4,
  options: {
    readonly gatewayId?: string;
    readonly resourceAuthorizer?: MobileResourceAuthorizer | null;
  } = {},
) {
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
    gatewayId: options.gatewayId ?? GATEWAY_ID,
    resourceAuthorizer: options.resourceAuthorizer ?? null,
    now: () => NOW,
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

test('stream and recovery quotas are isolated per authenticated user', async () => {
  const OTHER_USER_ID = "64b000000000000000000454";
  const harness = setup(1, 1);
  harness.database
    .prepare("INSERT INTO users (id, username) VALUES (?, ?)")
    .run(OTHER_USER_ID, "other");
  const endpointOther = harness.service.createEndpoint(OTHER_USER_ID, {
    displayName: "Other quota endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:4/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "other-model",
        capabilities: {
          streaming: "supported",
          toolCalling: "unsupported",
          imageInput: "unsupported",
        },
      },
    ],
  });
  const otherAuth: MobileAuthContext = {
    userId: OTHER_USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.read", "models.chat"],
    grantScopes: [
      {
        capability: "models.read",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
      {
        capability: "models.chat",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: {},
      },
    ],
  };
  const attempts: Array<{
    readonly userId: string;
    readonly chatId: string;
    readonly attemptId: string;
  }> = [];
  try {
    const first = await createAttempt(harness, 1);
    attempts.push({ ...first, userId: USER_ID });
    await waitFor(() => harness.providerCalls() === 1, "owner provider call");

    const otherChat = harness.service.createChat(OTHER_USER_ID, {});
    const otherPrompt = "cccccccc-cccc-4ccc-8ccc-cccccccc0401";
    await harness.readModel.appendPromptChunk(
      { promptId: otherPrompt, index: 0, totalChunks: 1, content: "other prompt" },
      otherAuth,
      new AbortController().signal,
    );
    const otherAttempt = await harness.readModel.send(
      {
        operationId: "dddddddd-dddd-4ddd-8ddd-dddddddd0401",
        chatId: otherChat.id,
        endpointId: endpointOther.id,
        modelId: "other-model",
        assistantId: null,
        promptId: otherPrompt,
      },
      otherAuth,
      new AbortController().signal,
    );
    attempts.push({ ...otherAttempt, userId: OTHER_USER_ID });
    await waitFor(() => harness.providerCalls() === 2, "other provider call");
    assert.equal(harness.readModel.trackedStreamCount, 2);

    const secondOwnerChat = harness.service.createChat(USER_ID, {});
    const secondOwnerPrompt = "cccccccc-cccc-4ccc-8ccc-cccccccc0402";
    await harness.readModel.appendPromptChunk(
      { promptId: secondOwnerPrompt, index: 0, totalChunks: 1, content: "second owner" },
      AUTH,
      new AbortController().signal,
    );
    await assert.rejects(
      harness.readModel.send(
        {
          operationId: "dddddddd-dddd-4ddd-8ddd-dddddddd0402",
          chatId: secondOwnerChat.id,
          endpointId: harness.endpoint.id,
          modelId: "limits-model",
          assistantId: null,
          promptId: secondOwnerPrompt,
        },
        AUTH,
        new AbortController().signal,
      ),
      (error: unknown) =>
        error instanceof MobileModelDomainError && error.code === "stream_capacity",
    );
    assert.equal(harness.service.getChat(USER_ID, secondOwnerChat.id).attempts.length, 0);
    assert.equal(harness.providerCalls(), 2);

    for (let index = 0; index < 4; index += 1) {
      await harness.readModel.recover(
        { chatId: first.chatId, attemptId: first.attemptId },
        AUTH,
        new AbortController().signal,
      );
    }
    await harness.readModel.recover(
      { chatId: otherAttempt.chatId, attemptId: otherAttempt.attemptId },
      otherAuth,
      new AbortController().signal,
    );
    assert.equal(harness.readModel.recoverySnapshotCount, 5);
    await harness.readModel.recover(
      { chatId: first.chatId, attemptId: first.attemptId },
      AUTH,
      new AbortController().signal,
    );
    assert.equal(harness.readModel.recoverySnapshotCount, 5);
  } finally {
    for (const gate of harness.gates) gate.resolve();
    await Promise.all(
      attempts.map((attempt) =>
        harness.service.waitForAttempt(attempt.userId, attempt.attemptId),
      ),
    );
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

test('server prompt chunk contract meets field/frame bounds at surrogate boundaries', () => {
  assert.equal(MOBILE_MODEL_CHUNK_CHARS, 8_192);
  assert.equal(MOBILE_MODEL_PROMPT_MAX_CHARS, 64_000);
  assert.equal(MOBILE_MODEL_PROMPT_MAX_CHUNKS, 8);
  const inputs = [
    "",
    "a",
    "😀",
    "a".repeat(64_000),
    "a".repeat(7_999) + "😀" + "b".repeat(55_999),
    "😀".repeat(32_000),
    '"'.repeat(64_000),
    "汉".repeat(64_000),
    ...[8_191, 16_383, 24_575, 32_767, 40_959, 49_151, 57_343].map(
      (position) =>
        "a".repeat(position) + "😀" + "b".repeat(64_000 - position - 2),
    ),
  ];
  for (const input of inputs) {
    const chunks = splitModelText(input);
    assert.equal(chunks.join(""), input);
    assert.ok(chunks.length >= 1 && chunks.length <= MOBILE_MODEL_PROMPT_MAX_CHUNKS);
    assert.ok(chunks.every((chunk) => chunk.length <= MOBILE_MODEL_CHUNK_CHARS));
    assert.ok(chunks.every((chunk) => chunk.length < 16 * 1024));
  }
});

test('model, conversation, user and expiry scopes fail closed while gateway scope stays authorized', async () => {
  const OTHER_USER_ID = "64b000000000000000000453";
  const owned = new Set<string>();
  const authorizer: MobileResourceAuthorizer = {
    isOwnedByUser(userId, resource) {
      return userId === USER_ID && owned.has(`${resource.kind}:${resource.id}`);
    },
  };
  const harness = setup(16, 4, { resourceAuthorizer: authorizer });
  harness.database
    .prepare("INSERT INTO users (id, username) VALUES (?, ?)")
    .run(OTHER_USER_ID, "other");
  const endpointB = harness.service.createEndpoint(USER_ID, {
    displayName: "B endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:2/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "model-b",
        capabilities: {
          streaming: "supported",
          toolCalling: "unsupported",
          imageInput: "unsupported",
        },
      },
    ],
  });
  const endpointOther = harness.service.createEndpoint(OTHER_USER_ID, {
    displayName: "Other endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:3/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "model-other",
        capabilities: {
          streaming: "supported",
          toolCalling: "unsupported",
          imageInput: "unsupported",
        },
      },
    ],
  });
  const modelAKey = `${harness.endpoint.id}::limits-model`;
  const modelBKey = `${endpointB.id}::model-b`;
  const chatA = harness.service.createChat(USER_ID, {});
  const chatB = harness.service.createChat(USER_ID, {});
  const chatConvA = harness.service.createChat(USER_ID, {});
  const chatConvB = harness.service.createChat(USER_ID, {});
  for (const value of [
    `model:${modelAKey}`,
    `model:${modelBKey}`,
    `conversation:${chatA.id}`,
    `conversation:${chatB.id}`,
    `conversation:${chatConvA.id}`,
    `conversation:${chatConvB.id}`,
  ]) {
    owned.add(value);
  }
  harness.service.createAssistant(USER_ID, {
    displayName: "Model B assistant",
    defaultEndpointId: endpointB.id,
    defaultModelId: "model-b",
  });
  const signal = new AbortController().signal;
  let sequence = 1;
  const nextPromptId = (): string =>
    `cccccccc-cccc-4ccc-8ccc-${(sequence++).toString(16).padStart(12, "0")}`;
  const nextOperationId = (): string =>
    `dddddddd-dddd-4ddd-8ddd-${(sequence++).toString(16).padStart(12, "0")}`;
  const stagePrompt = async (auth: MobileAuthContext, content = "hello"): Promise<string> => {
    const promptId = nextPromptId();
    await harness.readModel.appendPromptChunk(
      { promptId, index: 0, totalChunks: 1, content },
      auth,
      signal,
    );
    return promptId;
  };
  const gatewayAuth = (userId = USER_ID): MobileAuthContext => ({
    userId,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.read", "models.chat"],
    grantScopes: [
      {
        capability: "models.read",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
      {
        capability: "models.chat",
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: {},
      },
    ],
  });
  const modelAAuth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.read", "models.chat"],
    grantScopes: [
      {
        capability: "models.read",
        resource: { kind: "model", id: modelAKey },
        constraints: { readOnly: true },
      },
      {
        capability: "models.chat",
        resource: { kind: "model", id: modelAKey },
        constraints: {},
      },
    ],
  };
  const conversationAAuth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.chat"],
    grantScopes: [
      {
        capability: "models.chat",
        resource: { kind: "conversation", id: chatConvA.id },
        constraints: {},
      },
    ],
  };
  const isForbidden = (error: unknown): boolean =>
    error instanceof MobileProtocolError && error.code === "forbidden";
  const attempts: Array<{ readonly attemptId: string }> = [];

  try {
    const modelCatalog = await harness.readModel.getCatalog({}, modelAAuth, signal);
    assert.deepEqual(modelCatalog.models.map((model) => model.modelId), ["limits-model"]);
    assert.equal(modelCatalog.assistants[0]?.defaultModelKey, null);
    assert.equal(JSON.stringify(modelCatalog).includes("model-b"), false);
    await assert.rejects(
      () =>
        harness.readModel.getCatalog(
          {},
          { ...modelAAuth, userId: OTHER_USER_ID },
          signal,
        ),
      isForbidden,
    );
    const noAuthorizerModel = createMobileModelReadModel(harness.service, {
      gatewayId: GATEWAY_ID,
      now: () => NOW,
    });
    await assert.rejects(
      () => noAuthorizerModel.getCatalog({}, modelAAuth, signal),
      isForbidden,
    );
    noAuthorizerModel.dispose();

    const gatewayCatalog = await harness.readModel.getCatalog({}, gatewayAuth(), signal);
    assert.deepEqual(
      gatewayCatalog.models.map((model) => model.modelId).sort(),
      ["limits-model", "model-b"],
    );
    const otherCatalog = await harness.readModel.getCatalog(
      {},
      gatewayAuth(OTHER_USER_ID),
      signal,
    );
    assert.deepEqual(otherCatalog.models.map((model) => model.modelId), ["model-other"]);

    const activeGatewayAuth = gatewayAuth();
    const expiredGatewayAuth: MobileAuthContext = {
      ...activeGatewayAuth,
      grantScopes: activeGatewayAuth.grantScopes!.map((scope) => ({
        ...scope,
        constraints: { ...scope.constraints, expiresAt: NOW },
      })),
    };
    await assert.rejects(
      () => harness.readModel.getCatalog({}, expiredGatewayAuth, signal),
      isForbidden,
    );
    await assert.rejects(
      () =>
        harness.readModel.appendPromptChunk(
          {
            promptId: "cccccccc-cccc-4ccc-8ccc-cccccccc0399",
            index: 0,
            totalChunks: 1,
            content: "expired",
          },
          expiredGatewayAuth,
          signal,
        ),
      isForbidden,
    );

    const promptForInitialB = await stagePrompt(gatewayAuth());
    const initialB = await harness.readModel.send(
      {
        operationId: nextOperationId(),
        chatId: chatB.id,
        endpointId: endpointB.id,
        modelId: "model-b",
        assistantId: null,
        promptId: promptForInitialB,
      },
      gatewayAuth(),
      signal,
    );
    attempts.push(initialB);

    await assert.rejects(
      () =>
        harness.readModel.send(
          {
            operationId: nextOperationId(),
            chatId: chatA.id,
            endpointId: endpointB.id,
            modelId: "model-b",
            assistantId: null,
            promptId: nextPromptId(),
          },
          modelAAuth,
          signal,
        ),
      isForbidden,
    );
    const modelAPrompt = await stagePrompt(modelAAuth);
    const modelASend = await harness.readModel.send(
      {
        operationId: nextOperationId(),
        chatId: chatA.id,
        endpointId: harness.endpoint.id,
        modelId: "limits-model",
        assistantId: null,
        promptId: modelAPrompt,
      },
      modelAAuth,
      signal,
    );
    attempts.push(modelASend);
    assert.equal(modelASend.chatId, chatA.id);

    const conversationDeniedPrompt = await stagePrompt(conversationAAuth);
    await assert.rejects(
      () =>
        harness.readModel.send(
          {
            operationId: nextOperationId(),
            chatId: chatConvB.id,
            endpointId: endpointB.id,
            modelId: "model-b",
            assistantId: null,
            promptId: conversationDeniedPrompt,
          },
          conversationAAuth,
          signal,
        ),
      isForbidden,
    );
    const conversationAllowedSend = await harness.readModel.send(
      {
        operationId: nextOperationId(),
        chatId: chatConvA.id,
        endpointId: endpointB.id,
        modelId: "model-b",
        assistantId: null,
        promptId: conversationDeniedPrompt,
      },
      conversationAAuth,
      signal,
    );
    attempts.push(conversationAllowedSend);
    assert.equal(conversationAllowedSend.chatId, chatConvA.id);

    await assert.rejects(
      () =>
        harness.readModel.recover(
          { chatId: chatB.id, attemptId: initialB.attemptId },
          modelAAuth,
          signal,
        ),
      isForbidden,
    );
    await assert.rejects(
      () =>
        harness.readModel.recover(
          { chatId: chatB.id, attemptId: initialB.attemptId },
          conversationAAuth,
          signal,
        ),
      isForbidden,
    );
    const recovered = await harness.readModel.recover(
      { chatId: chatB.id, attemptId: initialB.attemptId },
      gatewayAuth(),
      signal,
    );
    assert.equal((recovered.attempt as { attemptId: string }).attemptId, initialB.attemptId);

    await assert.rejects(
      () =>
        harness.readModel.send(
          {
            operationId: nextOperationId(),
            chatId: chatB.id,
            endpointId: endpointB.id,
            modelId: "model-b",
            assistantId: null,
            promptId: promptForInitialB,
          },
          gatewayAuth(OTHER_USER_ID),
          signal,
        ),
      (error: unknown) => (error as { status?: number }).status === 404,
    );
    await assert.rejects(
      () =>
        harness.readModel.recover(
          { chatId: chatB.id, attemptId: initialB.attemptId },
          gatewayAuth(OTHER_USER_ID),
          signal,
        ),
      (error: unknown) => (error as { status?: number }).status === 404,
    );
  } finally {
    for (const gate of harness.gates) gate.resolve();
    await Promise.all(
      attempts.map((attempt) =>
        harness.service.waitForAttempt(USER_ID, attempt.attemptId),
      ),
    );
    harness.dispose();
  }
});
