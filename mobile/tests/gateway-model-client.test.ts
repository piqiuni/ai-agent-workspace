import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  GatewaySource,
  GatewaySourceCapability,
  GatewaySourceRealReady,
  GatewayStreamOpenInput,
  GatewayStreamSubscription,
} from '../src/features/connect';
import { createDirectAssistantClient } from '../src/features/models/createDirectAssistantClient';
import { createGatewayModelClient } from '../src/features/models/gatewayModelClient';
import {
  MOBILE_MODEL_CHUNK_CHARS,
  splitModelText,
} from '../src/features/models/modelChunks';
import { MobileModelController } from '../src/features/models/modelController';
import { ModelOperationRejectedError } from '../src/features/models/modelOperationErrors';
import type { MobileModelGatewayClient } from '../src/features/models/types';

const OP_SEND = '11111111-1111-4111-8111-111111111111';
const CHAT_ID = 'chat:v1:22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = 'ma:v1:33333333-3333-4333-8333-333333333333';
const ENDPOINT_ID = 'me:v1:44444444-4444-4444-8444-444444444444';

const CATALOG = {
  models: [
    {
      key: `${ENDPOINT_ID}::local-model`,
      endpointId: ENDPOINT_ID,
      modelId: 'local-model',
      displayName: 'Windows / local-model',
      protocol: 'openai-compatible-chat',
      available: true,
      streaming: 'supported',
      toolCalling: 'unknown',
      imageInput: 'unsupported',
    },
  ],
  assistants: [
    {
      id: 'as:v1:55555555-5555-4555-8555-555555555555',
      displayName: 'Local assistant',
      defaultModelKey: `${ENDPOINT_ID}::local-model`,
      defaultModelLabel: 'Windows / local-model',
    },
  ],
} as const;

function fullCapabilities(): GatewaySourceCapability[] {
  return [
    {
      id: 'core.models',
      revision: 1,
      support: 'supported',
      methods: [{ name: 'models.catalog', revision: 2, safety: 'read' }],
    },
    {
      id: 'core.direct-chat',
      revision: 1,
      support: 'supported',
      methods: [
        { name: 'models.chat.prompt', revision: 1, safety: 'operation' },
        { name: 'models.chat.create', revision: 1, safety: 'operation' },
        { name: 'models.chat.send', revision: 2, safety: 'operation' },
        { name: 'models.chat.cancel', revision: 1, safety: 'operation' },
        { name: 'models.chat.recover', revision: 2, safety: 'read' },
        { name: 'models.chat.follow', revision: 1, safety: 'stream' },
      ],
    },
  ];
}

function readySource(input: {
  capabilities?: GatewaySourceCapability[];
  request?: GatewaySourceRealReady['request'];
  openStream?: GatewaySourceRealReady['openStream'];
  onInvalidation?: () => () => void;
} = {}): GatewaySourceRealReady {
  return {
    mode: 'real-ready',
    gateway: {
      id: 'gw:v1:real',
      displayName: 'Windows Gateway',
      keyFingerprint: 'a'.repeat(64),
    },
    deviceId: 'dev:v1:real',
    connection: {
      gatewayId: 'gw:v1:real',
      deviceId: 'dev:v1:real',
      connectionId: 'conn-1',
      connectionEpoch: 'epoch-1',
      capabilitySetDigest: 'b'.repeat(64),
      protocolVersion: 1,
      gatewayVersion: '0.1.73',
      routeKind: 'relay',
      authenticatedAt: 1,
    },
    capabilities: input.capabilities ?? fullCapabilities(),
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'gw-real/dev-real',
    subscribeInvalidation: input.onInvalidation ?? (() => () => undefined),
    request:
      input.request ??
      (async () => {
        throw new Error('unexpected request');
      }),
    openStream:
      input.openStream ??
      (async () => {
        throw new Error('unexpected stream');
      }),
  };
}

function notReadySource(): GatewaySource {
  return {
    mode: 'real-not-ready',
    reason: 'offline',
    error: null,
    gateway: null,
    deviceId: null,
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'unpaired',
    subscribeInvalidation: () => () => undefined,
  };
}

function demoSource(): GatewaySource {
  return {
    mode: 'demo',
    gateway: null,
    deviceId: null,
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'demo',
    subscribeInvalidation: () => () => undefined,
  };
}

function operationReceipt(kind: string, id: string, state = 'completed') {
  return {
    operationId: OP_SEND,
    method: 'models.chat.test',
    state,
    fingerprintMatched: true,
    safeToResendSameOperationId: false,
    resultRef: { kind, id },
    settledAt: 1,
  };
}

function catalogPage() {
  return { ...CATALOG, nextPageToken: null };
}

function recoveryPage(
  content = '',
  sequence = 2,
  nextPageToken: string | null = null,
  reasoning = '',
) {
  const contentParts = splitModelText(content).map((text, index, chunks) => ({
    messageId: 'msg:v1:assistant',
    role: 'assistant' as const,
    attemptId: ATTEMPT_ID,
    createdAt: 2,
    field: 'content' as const,
    index,
    final: index === chunks.length - 1,
    text,
  }));
  const reasoningParts = reasoning
    ? splitModelText(reasoning).map((text, index, chunks) => ({
        messageId: 'msg:v1:assistant',
        role: 'assistant' as const,
        attemptId: ATTEMPT_ID,
        createdAt: 2,
        field: 'reasoning' as const,
        index,
        final: index === chunks.length - 1,
        text,
      }))
    : [];
  return {
    chatId: CHAT_ID,
    attempt: {
      attemptId: ATTEMPT_ID,
      state: 'in_flight',
      cursor: { epoch: 'attempt-epoch', sequence },
      cancelRequested: false,
      usage: null,
      errorCode: null,
    },
    parts: [
      {
        messageId: 'msg:v1:user',
        role: 'user' as const,
        attemptId: null,
        createdAt: 1,
        field: 'content' as const,
        index: 0,
        final: true,
        text: 'hello',
      },
      ...contentParts,
      ...reasoningParts,
    ],
    nextPageToken,
  };
}

test('real-mode assistant client selection never falls back to fixtures on not-ready sources', () => {
  let realCalls = 0;
  let demoCalls = 0;
  const realClient = {} as MobileModelGatewayClient;
  const demoClient = {} as MobileModelGatewayClient;
  const factories = {
    createReal: () => {
      realCalls += 1;
      return realClient;
    },
    createDemo: () => {
      demoCalls += 1;
      return demoClient;
    },
  };

  assert.equal(createDirectAssistantClient(readySource(), factories), realClient);
  assert.equal(createDirectAssistantClient(notReadySource(), factories), null);
  assert.equal(createDirectAssistantClient(demoSource(), factories), demoClient);
  assert.equal(realCalls, 1);
  assert.equal(demoCalls, 1);
});

test('real model catalog requires models.read and disables models without models.chat methods', async () => {
  const catalogOnly = readySource({
    capabilities: fullCapabilities().slice(0, 1),
    request: async (method) => {
      assert.equal(method, 'models.catalog');
      return catalogPage();
    },
  });
  const disabled = await createGatewayModelClient(catalogOnly).getCatalog();
  assert.equal(disabled.models[0]?.available, false);
  assert.equal(disabled.models[0]?.toolCalling, 'unknown');

  let requests = 0;
  const noCatalog = readySource({
    capabilities: fullCapabilities().slice(1),
    request: async () => {
      requests += 1;
      return catalogPage();
    },
  });
  await assert.rejects(
    createGatewayModelClient(noCatalog).getCatalog(),
    /model_catalog_unsupported/,
  );
  assert.equal(requests, 0);
});

test('real model client requires the negotiated method revisions', async () => {
  const oldSend = fullCapabilities().map((capability) =>
    capability.id !== 'core.direct-chat'
      ? capability
      : {
          ...capability,
          methods: capability.methods.map((method) =>
            method.name === 'models.chat.send' ? { ...method, revision: 1 } : method,
          ),
        },
  );
  const disabled = await createGatewayModelClient(
    readySource({
      capabilities: oldSend,
      request: async () => catalogPage(),
    }),
  ).getCatalog();
  assert.equal(disabled.models[0]?.available, false);

  const oldCatalog = fullCapabilities().map((capability) =>
    capability.id !== 'core.models'
      ? capability
      : {
          ...capability,
          methods: capability.methods.map((method) => ({ ...method, revision: 1 })),
        },
  );
  let requests = 0;
  await assert.rejects(
    createGatewayModelClient(
      readySource({
        capabilities: oldCatalog,
        request: async () => {
          requests += 1;
          return catalogPage();
        },
      }),
    ).getCatalog(),
    /model_catalog_incompatible/,
  );
  assert.equal(requests, 0);
});

test('paged model catalog is reassembled before public validation', async () => {
  const secondModel = {
    ...CATALOG.models[0],
    key: `${ENDPOINT_ID}::second-model`,
    modelId: 'second-model',
    displayName: 'Windows / second-model',
  };
  const assistant = {
    ...CATALOG.assistants[0],
    defaultModelKey: secondModel.key,
    defaultModelLabel: secondModel.displayName,
  };
  const pageTokens: Array<string | undefined> = [];
  const source = readySource({
    request: async (method, params) => {
      assert.equal(method, 'models.catalog');
      pageTokens.push(typeof params.pageToken === 'string' ? params.pageToken : undefined);
      return params.pageToken === 'page_2'
        ? { models: [secondModel], assistants: [assistant], nextPageToken: null }
        : { models: [CATALOG.models[0]], assistants: [], nextPageToken: 'page_2' };
    },
  });
  const catalog = await createGatewayModelClient(source).getCatalog();
  assert.deepEqual(pageTokens, [undefined, 'page_2']);
  assert.deepEqual(catalog.models.map((model) => model.modelId), [
    'local-model',
    'second-model',
  ]);
  assert.equal(catalog.assistants[0]?.defaultModelKey, secondModel.key);
});

test('real model client sends operation-backed chat lifecycle and recovers without transport metadata', async () => {
  const calls: Array<{
    method: string;
    params: Readonly<Record<string, unknown>>;
    operationId?: string;
  }> = [];
  const promptId = '99999999-9999-4999-8999-999999999999';
  const promptOperationId = '88888888-8888-4888-8888-888888888888';
  const createOperationId = '77777777-7777-4777-8777-777777777777';
  const statusOperationId = '55555555-5555-4555-8555-555555555555';
  const source = readySource({
    request: async (method, params, options) => {
      calls.push({ method, params, ...(options?.operationId ? { operationId: options.operationId } : {}) });
      if (method === 'models.catalog') return catalogPage();
      if (method === 'models.chat.prompt') {
        assert.equal(options?.operationId, promptOperationId);
        return operationReceipt('model_prompt', String(params.promptId));
      }
      if (method === 'models.chat.create') return operationReceipt('model_chat', CHAT_ID);
      if (method === 'models.chat.send') {
        assert.equal(options?.operationId, OP_SEND);
        return operationReceipt('model_attempt', ATTEMPT_ID, 'accepted');
      }
      if (method === 'models.chat.cancel') {
        return operationReceipt('model_attempt', ATTEMPT_ID);
      }
      if (method === 'models.chat.recover') return recoveryPage('partial', 4);
      if (method === 'operations.status') {
        return {
          operationId: params.operationId,
          state: 'accepted',
          resultRef: { kind: 'model_attempt', id: ATTEMPT_ID },
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const client = createGatewayModelClient(source);

  assert.equal((await client.getCatalog()).models[0]?.available, true);
  await client.preparePrompt({
    promptId,
    chunks: [
      {
        operationId: promptOperationId,
        index: 0,
        totalChunks: 1,
        content: 'hello',
      },
    ],
  });
  assert.deepEqual(
    await client.createChat({ assistantId: null, operationId: createOperationId }),
    { chatId: CHAT_ID },
  );
  const dispatched = await client.dispatchSend({
    operationId: OP_SEND,
    chatId: CHAT_ID,
    endpointId: ENDPOINT_ID,
    modelId: 'local-model',
    assistantId: null,
    promptId,
  });
  assert.deepEqual(dispatched, { chatId: CHAT_ID, attemptId: ATTEMPT_ID });
  const recovered = await client.recover({
    chatId: CHAT_ID,
    attemptId: ATTEMPT_ID,
    cursor: { epoch: 'attempt-epoch', sequence: 1 },
  });
  assert.equal(recovered.attempt.attemptId, ATTEMPT_ID);
  assert.equal(recovered.messages.at(-1)?.content, 'partial');
  await client.cancel({ chatId: CHAT_ID, attemptId: ATTEMPT_ID });
  assert.deepEqual(await client.resolveOperation({ operationId: statusOperationId }), {
    operationId: statusOperationId,
    state: 'accepted',
    resultRef: { kind: 'model_attempt', id: ATTEMPT_ID },
    errorCode: null,
  });

  const promptCall = calls.find((call) => call.method === 'models.chat.prompt');
  const createCall = calls.find((call) => call.method === 'models.chat.create');
  const sendCall = calls.find((call) => call.method === 'models.chat.send');
  const cancelCall = calls.find((call) => call.method === 'models.chat.cancel');
  assert.equal(promptCall?.operationId, promptOperationId);
  assert.equal(createCall?.operationId, createOperationId);
  assert.equal(sendCall?.operationId, OP_SEND);
  assert.equal('content' in (sendCall?.params ?? {}), false);
  assert.equal(sendCall?.params.promptId, promptId);
  assert.match(cancelCall?.operationId ?? '', /^[0-9a-f-]{36}$/);
  assert.notEqual(cancelCall?.operationId, promptOperationId);
  const serialized = JSON.stringify(calls);
  for (const forbidden of ['baseUrl', 'credential', 'authorization', 'systemPrompt', 'apiKey']) {
    assert.equal(serialized.includes(forbidden), false);
  }
});

test('rejected operation receipts surface a deterministic no-side-effect error', async () => {
  const source = readySource({
    request: async (method) => {
      if (method === 'models.chat.send') {
        return {
          operationId: OP_SEND,
          method,
          state: 'rejected',
          fingerprintMatched: true,
          safeToResendSameOperationId: false,
          error: { code: 'conflict' },
          settledAt: 1,
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  await assert.rejects(
    createGatewayModelClient(source).dispatchSend({
      operationId: OP_SEND,
      chatId: CHAT_ID,
      endpointId: ENDPOINT_ID,
      modelId: 'local-model',
      assistantId: null,
      promptId: '99999999-9999-4999-8999-999999999999',
    }),
    (error: unknown) =>
      error instanceof ModelOperationRejectedError && error.errorCode === 'conflict',
  );
});

test('model prompts and recovery pages stay below shared string and control-frame limits', async () => {
  const promptId = '12121212-1212-4121-8121-121212121212';
  const largeContent = '汉'.repeat(24_000);
  const reasoning = '思'.repeat(9_000);
  assert.ok(Buffer.byteLength(largeContent, 'utf8') > 64 * 1024);
  const promptChunks = splitModelText(largeContent);
  assert.equal(promptChunks.length, 3);
  const contentParts = splitModelText(largeContent).map((text, index, chunks) => ({
    messageId: 'msg:v1:assistant',
    role: 'assistant' as const,
    attemptId: ATTEMPT_ID,
    createdAt: 2,
    field: 'content' as const,
    index,
    final: index === chunks.length - 1,
    text,
  }));
  const reasoningParts = splitModelText(reasoning).map((text, index, chunks) => ({
    messageId: 'msg:v1:assistant',
    role: 'assistant' as const,
    attemptId: ATTEMPT_ID,
    createdAt: 2,
    field: 'reasoning' as const,
    index,
    final: index === chunks.length - 1,
    text,
  }));
  const attempt = recoveryPage('', 7).attempt;
  const pages = new Map<string | undefined, unknown>([
    [
      undefined,
      {
        chatId: CHAT_ID,
        attempt,
        parts: [recoveryPage().parts[0]!, contentParts[0]!],
        nextPageToken: 'page_2',
      },
    ],
    [
      'page_2',
      {
        chatId: CHAT_ID,
        attempt,
        parts: [contentParts[1]!],
        nextPageToken: 'page_3',
      },
    ],
    [
      'page_3',
      {
        chatId: CHAT_ID,
        attempt,
        parts: [contentParts[2]!, ...reasoningParts],
        nextPageToken: null,
      },
    ],
  ]);
  const promptRequests: Array<Readonly<Record<string, unknown>>> = [];
  let recoverFrames = 0;
  const source = readySource({
    request: async (method, params, options) => {
      if (method === 'models.catalog') return catalogPage();
      if (method === 'models.chat.prompt') {
        promptRequests.push(params);
        assert.equal(options?.operationId === undefined, false);
        assert.ok(String(params.content).length <= MOBILE_MODEL_CHUNK_CHARS);
        assert.ok(
          Buffer.byteLength(
            JSON.stringify({
              v: 1,
              type: 'request',
              method,
              params,
              operationId: options?.operationId,
            }),
            'utf8',
          ) < 64 * 1024,
        );
        return operationReceipt('model_prompt', String(params.promptId));
      }
      if (method === 'models.chat.send') {
        assert.equal('content' in params, false);
        return operationReceipt('model_attempt', ATTEMPT_ID, 'accepted');
      }
      if (method === 'models.chat.recover') {
        recoverFrames += 1;
        const page = pages.get(
          typeof params.pageToken === 'string' ? params.pageToken : undefined,
        );
        assert.ok(page);
        assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') < 64 * 1024);
        for (const part of (page as { parts: Array<{ text: string }> }).parts) {
          assert.ok(part.text.length < 16 * 1024);
        }
        return page;
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const client = createGatewayModelClient(source);
  await client.preparePrompt({
    promptId,
    chunks: promptChunks.map((content, index) => ({
      operationId: `13131313-1313-4131-8131-13131313131${index}`,
      index,
      totalChunks: promptChunks.length,
      content,
    })),
  });
  await client.dispatchSend({
    operationId: OP_SEND,
    chatId: CHAT_ID,
    endpointId: ENDPOINT_ID,
    modelId: 'local-model',
    assistantId: null,
    promptId,
  });
  const recovered = await client.recover({
    chatId: CHAT_ID,
    attemptId: ATTEMPT_ID,
    cursor: { epoch: 'attempt-epoch', sequence: 1 },
  });

  assert.equal(promptRequests.length, 3);
  assert.equal(recoverFrames, 3);
  assert.equal(recovered.messages.at(-1)?.content, largeContent);
  assert.equal(recovered.messages.at(-1)?.reasoning, reasoning);
});

test('real model stream maps deltas, usage, finish and cursor acks', async () => {
  let opened: GatewayStreamOpenInput | null = null;
  const acked: Array<{ streamId: string; epoch: string; seq: number }> = [];
  let closeCalls = 0;
  const subscription: GatewayStreamSubscription = {
    subscriptionId: '66666666-6666-4666-8666-666666666666',
    topic: 'model.attempt',
    mode: 'replay_then_live',
    closed: false,
    ack: async (cursor) => {
      acked.push({ ...cursor });
    },
    close: async () => {
      closeCalls += 1;
    },
  };
  const source = readySource({
    openStream: async (input) => {
      opened = input;
      return subscription;
    },
  });
  const client = createGatewayModelClient(source);
  const events: unknown[] = [];
  let disconnects = 0;
  const handle = await client.stream({
    chatId: CHAT_ID,
    attemptId: ATTEMPT_ID,
    cursor: { epoch: 'attempt-epoch', sequence: 2 },
    onEvent: (event) => events.push(event),
    onDisconnect: () => {
      disconnects += 1;
    },
  });
  const streamInput = opened as GatewayStreamOpenInput | null;
  assert.ok(streamInput);
  assert.equal(streamInput.method, 'models.chat.follow');
  assert.deepEqual(streamInput.params, {
    topic: 'model.attempt',
    target: { kind: 'model.conversation', id: CHAT_ID },
    fromCursor: {
      streamId: ATTEMPT_ID,
      epoch: 'attempt-epoch',
      seq: 2,
    },
  });

  const cursor = (seq: number) => ({
    streamId: ATTEMPT_ID,
    epoch: 'attempt-epoch',
    seq,
  });
  await streamInput.onEvent({
    kind: 'delta',
    cursor: cursor(3),
    delta: { type: 'reasoning_delta', attemptId: ATTEMPT_ID, delta: 'plan' },
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await streamInput.onEvent({
    kind: 'delta',
    cursor: cursor(4),
    delta: { type: 'text_delta', attemptId: ATTEMPT_ID, delta: 'hello' },
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await streamInput.onEvent({
    kind: 'delta',
    cursor: cursor(5),
    delta: {
      type: 'usage',
      attemptId: ATTEMPT_ID,
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    },
  });
  await streamInput.onEvent({
    kind: 'delta',
    cursor: cursor(6),
    delta: {
      type: 'finish',
      attemptId: ATTEMPT_ID,
      state: 'completed',
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
      errorCode: null,
    },
  });
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    events.map((event) => (event as { type: string }).type),
    ['reasoning_delta', 'text_delta', 'usage', 'finish'],
  );
  assert.deepEqual(acked, [
    { ...cursor(3), streamId: ATTEMPT_ID },
    { ...cursor(4), streamId: ATTEMPT_ID },
    { ...cursor(6), streamId: ATTEMPT_ID },
  ]);

  await streamInput.onEvent({
    kind: 'resync-required',
    reason: 'cursor_ahead',
  });
  assert.equal(disconnects, 1);
  await handle.close();
  assert.equal(closeCalls, 1);
});

test('real model controller recovers by cursor after disconnect without a second chat send', async () => {
  let sendCalls = 0;
  let recoverCalls = 0;
  const streamInputs: GatewayStreamOpenInput[] = [];
  let recoverSequence = 4;
  const source = readySource({
    request: async (method, params) => {
      if (method === 'models.catalog') return catalogPage();
      if (method === 'models.chat.prompt') {
        return operationReceipt('model_prompt', String(params.promptId));
      }
      if (method === 'models.chat.create') return operationReceipt('model_chat', CHAT_ID);
      if (method === 'models.chat.send') {
        sendCalls += 1;
        return operationReceipt('model_attempt', ATTEMPT_ID, 'accepted');
      }
      if (method === 'models.chat.recover') {
        recoverCalls += 1;
        return recoveryPage(recoverCalls === 1 ? '' : 'recovered', recoverSequence);
      }
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`);
    },
    openStream: async (input) => {
      streamInputs.push(input);
      return {
        subscriptionId: `66666666-6666-4666-8666-${String(streamInputs.length).padStart(12, '0')}`,
        topic: 'model.attempt',
        mode: 'replay_then_live',
        closed: false,
        ack: async () => undefined,
        close: async () => undefined,
      };
    },
  });
  const controller = new MobileModelController(createGatewayModelClient(source));
  await controller.start();
  assert.equal(await controller.send({ operationId: OP_SEND, content: 'hello' }), true);
  assert.equal(sendCalls, 1);
  streamInputs[0]?.onInvalidated?.({
    code: 'transport-unavailable',
    safeToRetrySameOperation: true,
  } as never);
  assert.equal(controller.getState().phase, 'offline');

  recoverSequence = 7;
  assert.equal(await controller.resume(), true);
  assert.equal(sendCalls, 1);
  assert.equal(recoverCalls, 2);
  assert.deepEqual(streamInputs.at(-1)?.params.fromCursor, {
    streamId: ATTEMPT_ID,
    epoch: 'attempt-epoch',
    seq: 7,
  });
  assert.equal(
    controller.getState().messages.find((message) => message.role === 'assistant')?.content,
    'recovered',
  );
  await controller.dispose();
});
