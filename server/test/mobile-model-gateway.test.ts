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
import {
  MOBILE_MODEL_CHUNK_CHARS,
  registerMobileModelGateway,
  splitModelText,
} from "../src/mobile/models/index.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const NOW = 1_800_000_000_000;
const MASTER = Buffer.alloc(32, 0x52);
const USER_ID = "64b000000000000000000452";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const CREDENTIAL = "sk-test-452-never-sent";
const BASE_URL = "http://127.0.0.1:11435/v1";
const SYSTEM_PROMPT = "PRIVATE SYSTEM PROMPT FOR 452";
const MAX_FRAME_BYTES = 64 * 1024;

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

function operationId(value: number): string {
  return `aaaaaaaa-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;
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
  grants: readonly ("models.read" | "models.chat")[],
): Promise<{
  readonly connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>;
  readonly messages: ProtocolMessage[];
}> {
  const messages: ProtocolMessage[] = [];
  const auth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants,
    grantScopes: grants.map((capability) => ({
      capability,
      resource: { kind: "gateway" as const, id: runtime.gateway.gatewayId },
      constraints: capability === "models.read" ? { readOnly: true as const } : {},
    })),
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
  return { connection, messages };
}

async function request(
  connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>,
  messages: readonly ProtocolMessage[],
  nextId: () => string,
  method: string,
  params: JsonObject,
  operation?: string,
): Promise<Response> {
  const requestId = nextId();
  const message: Request = {
    v: 1,
    type: "request",
    requestId,
    method,
    params,
    ...(operation ? { operationId: operation } : {}),
  };
  assert.ok(
    Buffer.byteLength(JSON.stringify(message), "utf8") <= MAX_FRAME_BYTES,
    `request ${method} exceeded control frame limit`,
  );
  await connection.receive(message);
  const response = findResponse(messages, requestId);
  assert.ok(
    Buffer.byteLength(JSON.stringify(response), "utf8") <= MAX_FRAME_BYTES,
    `response ${method} exceeded control frame limit`,
  );
  return response;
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

async function sendPrompt(
  connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>,
  messages: readonly ProtocolMessage[],
  ids: () => string,
  promptId: string,
  content: string,
  operationStart: number,
): Promise<void> {
  const chunks = splitModelText(content);
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    assert.ok(chunk.length <= MOBILE_MODEL_CHUNK_CHARS);
    assert.ok(chunk.length < 16 * 1024);
    success(
      await request(
        connection,
        messages,
        ids,
        "models.chat.prompt",
        {
          promptId,
          index,
          totalChunks: chunks.length,
          content: chunk,
        },
        operationId(operationStart + index),
      ),
    );
  }
}

interface RecoveryView {
  readonly attempt: {
    readonly attemptId: string;
    readonly state: string;
    readonly cursor: { readonly epoch: string; readonly sequence: number };
    readonly usage: { readonly totalTokens: number | null } | null;
  };
  readonly messages: Array<{ readonly content: string; readonly reasoning: string }>;
  readonly pages: number;
}

async function recoverAll(
  connection: ReturnType<MobileGatewayRuntime["createProtocolConnection"]>,
  messages: readonly ProtocolMessage[],
  ids: () => string,
  chatId: string,
  attemptId: string,
): Promise<RecoveryView> {
  const byMessage = new Map<
    string,
    {
      content: Map<number, string>;
      reasoning: Map<number, string>;
      contentFinal: boolean;
      reasoningFinal: boolean;
    }
  >();
  const order: string[] = [];
  let pageToken: string | undefined;
  let pages = 0;
  let attempt: RecoveryView["attempt"] | null = null;
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const response = success(
      await request(
        connection,
        messages,
        ids,
        "models.chat.recover",
        {
          chatId,
          attemptId,
          ...(pageToken ? { pageToken } : {}),
        },
      ),
    );
    const page = response.result as unknown as {
      chatId: string;
      attempt: RecoveryView["attempt"];
      parts: Array<{
        messageId: string;
        field: "content" | "reasoning";
        index: number;
        final: boolean;
        text: string;
      }>;
      nextPageToken: string | null;
    };
    assert.equal(page.chatId, chatId);
    assert.equal(page.attempt.attemptId, attemptId);
    assert.ok(Buffer.byteLength(JSON.stringify(page), "utf8") < MAX_FRAME_BYTES);
    attempt = page.attempt;
    pages += 1;
    for (const part of page.parts) {
      assert.ok(part.text.length <= MOBILE_MODEL_CHUNK_CHARS);
      assert.ok(part.text.length < 16 * 1024);
      let entry = byMessage.get(part.messageId);
      if (!entry) {
        entry = {
          content: new Map(),
          reasoning: new Map(),
          contentFinal: false,
          reasoningFinal: false,
        };
        byMessage.set(part.messageId, entry);
        order.push(part.messageId);
      }
      const bucket = part.field === "content" ? entry.content : entry.reasoning;
      bucket.set(part.index, part.text);
      if (part.field === "content") entry.contentFinal = entry.contentFinal || part.final;
      else entry.reasoningFinal = entry.reasoningFinal || part.final;
    }
    if (page.nextPageToken === null) break;
    pageToken = page.nextPageToken;
  }
  assert.ok(attempt);
  const projected = order.map((messageId) => {
    const entry = byMessage.get(messageId)!;
    const join = (bucket: Map<number, string>) =>
      Array.from(bucket.entries())
        .sort(([left], [right]) => left - right)
        .map(([, text]) => text)
        .join("");
    return {
      content: join(entry.content),
      reasoning: join(entry.reasoning),
    };
  });
  return { attempt, messages: projected, pages };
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
  let providerPrompt = "";
  const scripts: Array<(signal: AbortSignal) => AsyncIterable<CanonicalModelEvent>> = [
    async function* normalScript(signal) {
      yield { type: "response_started", upstreamRequestId: "local-substitute-1" };
      await firstWave.promise;
      signal.throwIfAborted();
      yield { type: "reasoning_delta", text: "理".repeat(9_000) };
      yield { type: "text_delta", text: "a".repeat(18_000) };
      await secondWave.promise;
      signal.throwIfAborted();
      yield { type: "text_delta", text: "汉".repeat(10_000) };
      yield { type: "text_delta", text: "汉".repeat(10_000) };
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
    streamChat(input) {
      providerCalls += 1;
      const user = [...input.messages].reverse().find((message) => message.role === "user");
      providerPrompt = typeof user?.content === "string" ? user.content : "";
      const script = scripts.shift();
      if (!script) throw new Error("unexpected provider call");
      return script(input.signal ?? new AbortController().signal);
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
  const extraModels = Array.from({ length: 120 }, (_, index) => ({
    modelId: `model-${"x".repeat(120)}-${index}`,
    capabilities: {
      streaming: "supported" as const,
      toolCalling: "unknown" as const,
      imageInput: "unsupported" as const,
    },
  }));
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
      ...extraModels,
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
  assert.deepEqual(
    chatOnly.capabilities
      .find((capability) => capability.id === "core.direct-chat")
      ?.methods.map((method) => [method.name, method.safety]),
    [
      ["models.chat.cancel", "operation"],
      ["models.chat.create", "operation"],
      ["models.chat.follow", "stream"],
      ["models.chat.prompt", "operation"],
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
    const full = await connect(runtime, ["models.read", "models.chat"]);
    const ids = uuidCounter();
    const catalogModels: unknown[] = [];
    const catalogAssistants: unknown[] = [];
    let catalogToken: string | undefined;
    let catalogBytes = 0;
    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const response = success(
        await request(
          full.connection,
          full.messages,
          ids,
          "models.catalog",
          catalogToken ? { pageToken: catalogToken } : {},
        ),
      );
      const page = response.result as unknown as {
        models: unknown[];
        assistants: unknown[];
        nextPageToken: string | null;
      };
      catalogBytes += Buffer.byteLength(JSON.stringify(page), "utf8");
      assert.ok(Buffer.byteLength(JSON.stringify(page), "utf8") < MAX_FRAME_BYTES);
      catalogModels.push(...page.models);
      catalogAssistants.push(...page.assistants);
      if (page.nextPageToken === null) break;
      catalogToken = page.nextPageToken;
    }
    assert.ok(catalogModels.length >= 120);
    assert.ok(catalogAssistants.length >= 1);
    assert.ok(catalogBytes > MAX_FRAME_BYTES);
    const catalogJson = JSON.stringify({ models: catalogModels, assistants: catalogAssistants });
    for (const forbidden of [CREDENTIAL, BASE_URL, SYSTEM_PROMPT, "systemPrompt", "baseUrl", "credential"]) {
      assert.equal(catalogJson.includes(forbidden), false);
    }
    const adversarialPrompt = "a".repeat(7_999) + "😀" + "b".repeat(55_999);
    assert.equal(adversarialPrompt.length, 64_000);
    assert.equal(splitModelText(adversarialPrompt).length, 8);
    await sendPrompt(
      full.connection,
      full.messages,
      ids,
      "ffffffff-ffff-4fff-8fff-ffffffffffff",
      adversarialPrompt,
      300,
    );

    const chatCreated = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.create",
        { assistantId: null },
        operationId(1),
      ),
    ).result as unknown as { resultRef?: { kind: string; id: string } };
    const chatId = chatCreated.resultRef?.id;
    assert.match(chatId ?? "", /^chat:v1:/);
    const promptId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const largePrompt = "汉".repeat(24_000);
    assert.ok(Buffer.byteLength(largePrompt, "utf8") > 64 * 1024);
    await sendPrompt(full.connection, full.messages, ids, promptId, largePrompt, 100);
    const sendParams = {
      chatId: chatId!,
      endpointId: endpoint.id,
      modelId: "local-substitute",
      assistantId: null,
      promptId,
    };
    const sendReceipt = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.send",
        sendParams,
        operationId(2),
      ),
    ).result as unknown as { state: string; resultRef?: { kind: string; id: string } };
    const attemptId = sendReceipt.resultRef?.id;
    assert.equal(sendReceipt.state, "accepted");
    assert.match(attemptId ?? "", /^ma:v1:/);
    await waitFor(() => providerCalls === 1, "provider start");
    assert.equal(providerPrompt, largePrompt);
    const duplicateSend = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.send",
        sendParams,
        operationId(2),
      ),
    ).result as unknown as { resultRef?: { id: string } };
    assert.equal(duplicateSend.resultRef?.id, attemptId);
    assert.equal(providerCalls, 1);

    const operationStatus = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "operations.status",
        { operationId: operationId(2) },
      ),
    ).result as unknown as {
      state: string;
      resultRef?: { kind: string; id: string };
    };
    assert.equal(operationStatus.state, "accepted");
    assert.deepEqual(operationStatus.resultRef, {
      kind: "model_attempt",
      id: attemptId,
    });
    const busyPromptId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    await sendPrompt(
      full.connection,
      full.messages,
      ids,
      busyPromptId,
      "second message while first is active",
      500,
    );
    const busyReceipt = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "models.chat.send",
        { ...sendParams, promptId: busyPromptId },
        operationId(52),
      ),
    ).result as unknown as {
      state: string;
      error?: { code: string };
    };
    assert.equal(busyReceipt.state, "rejected");
    assert.equal(busyReceipt.error?.code, "conflict");
    const busyStatus = success(
      await request(
        full.connection,
        full.messages,
        ids,
        "operations.status",
        { operationId: operationId(52) },
      ),
    ).result as unknown as {
      state: string;
      error?: { code: string };
    };
    assert.equal(busyStatus.state, "rejected");
    assert.equal(busyStatus.error?.code, "conflict");
    assert.equal(providerCalls, 1);
    assert.equal(chatService.getChat(USER_ID, chatId!).attempts.length, 1);

    const initial = await recoverAll(
      full.connection,
      full.messages,
      ids,
      chatId!,
      attemptId!,
    );
    assert.equal(initial.attempt.state, "in_flight");
    assert.equal(initial.messages.at(-1)?.content, "");
    assert.deepEqual(initial.messages.at(-1)?.reasoning, "");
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
        ).length >= 5,
      "first streamed wave",
    );
    const initialDeltas = streamEvents(full.messages, follow.subscriptionId)
      .filter((message) => message.event.kind === "delta")
      .slice(0, 5);
    for (const message of initialDeltas) {
      assert.ok(Buffer.byteLength(JSON.stringify(message), "utf8") < MAX_FRAME_BYTES);
      if (message.event.kind !== "delta") continue;
      if (typeof message.event.delta === "object" && message.event.delta && "delta" in message.event.delta) {
        assert.ok(String(message.event.delta.delta).length <= MOBILE_MODEL_CHUNK_CHARS);
      }
      await ack(full.connection, follow.subscriptionId, message.event.cursor);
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
    secondWave.resolve();
    await chatService.waitForAttempt(USER_ID, attemptId!);
    await waitFor(
      () =>
        streamEvents(reconnected.messages, resume.subscriptionId).some(
          (message) =>
            message.event.kind === "delta" &&
            (message.event.delta as { type?: string }).type === "finish",
        ),
      "replayed terminal event",
    );
    const replayed = streamEvents(reconnected.messages, resume.subscriptionId)
      .filter((message) => message.event.kind === "delta")
      .map((message) => message.event.kind === "delta" ? message.event.delta : null) as Array<
        { type: string; delta?: string; state?: string; usage?: { totalTokens: number | null } }
      >;
    assert.equal(replayed.filter((event) => event.type === "text_delta").length, 4);
    assert.equal(replayed.at(-1)?.type, "finish");
    assert.equal(replayed.at(-1)?.state, "completed");
    assert.equal(providerCalls, 1);

    const recovered = await recoverAll(
      reconnected.connection,
      reconnected.messages,
      reconnectIds,
      chatId!,
      attemptId!,
    );
    assert.equal(recovered.attempt.state, "completed");
    assert.equal(recovered.attempt.usage?.totalTokens, 7);
    assert.equal(recovered.messages.at(-1)?.content, `${"a".repeat(18_000)}${"汉".repeat(20_000)}`);
    assert.equal(recovered.messages.at(-1)?.reasoning, "理".repeat(9_000));
    assert.ok(recovered.pages > 1);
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
          fromCursor: {
            streamId: lastCursor.streamId,
            epoch: "stale-epoch",
            seq: lastCursor.seq,
          },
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
    await resyncConnection.connection.close("test_done");

    const cancelChat = success(
      await request(
        reconnected.connection,
        reconnected.messages,
        reconnectIds,
        "models.chat.create",
        { assistantId: null },
        operationId(3),
      ),
    ).result as unknown as { resultRef?: { id: string } };
    const cancelPromptId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await sendPrompt(
      reconnected.connection,
      reconnected.messages,
      reconnectIds,
      cancelPromptId,
      "Wait for stop",
      200,
    );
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
          promptId: cancelPromptId,
        },
        operationId(4),
      ),
    ).result as unknown as { resultRef?: { id: string } };
    const cancelAttemptId = cancelAttemptReceipt.resultRef!.id;
    assert.equal(providerCalls, 2);
    const cancelInitial = await recoverAll(
      reconnected.connection,
      reconnected.messages,
      reconnectIds,
      cancelChat.resultRef!.id,
      cancelAttemptId,
    );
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
        operationId(5),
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
    const cancelSnapshot = await recoverAll(
      reconnected.connection,
      reconnected.messages,
      reconnectIds,
      cancelChat.resultRef!.id,
      cancelAttemptId,
    );
    assert.ok(
      cancelSnapshot.attempt.state === "canceled" ||
        cancelSnapshot.attempt.state === "outcome_unknown",
    );
    assert.equal(fetchCalls, 0);
    const delivered = JSON.stringify([full.messages, reconnected.messages]);
    assert.equal(delivered.includes(CREDENTIAL), false);
    assert.equal(delivered.includes(BASE_URL), false);
    assert.equal(delivered.includes(SYSTEM_PROMPT), false);
    await reconnected.connection.close("test_done");
  } finally {
    globalThis.fetch = originalFetch;
    await runtime.close();
    database.close();
  }
});
