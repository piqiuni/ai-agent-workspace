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
import { MobileModelController } from '../src/features/models/modelController';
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
      methods: [{ name: 'models.catalog', revision: 1, safety: 'read' }],
    },
    {
      id: 'core.direct-chat',
      revision: 1,
      support: 'supported',
      methods: [
        { name: 'models.chat.create', revision: 1, safety: 'operation' },
        { name: 'models.chat.send', revision: 1, safety: 'operation' },
        { name: 'models.chat.cancel', revision: 1, safety: 'operation' },
        { name: 'models.chat.recover', revision: 1, safety: 'read' },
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

function snapshot(content = '', sequence = 2) {
  return {
    chatId: CHAT_ID,
    messages: [
      {
        id: 'msg:v1:user',
        role: 'user',
        content: 'hello',
        reasoning: '',
        attemptId: null,
        createdAt: 1,
      },
      {
        id: 'msg:v1:assistant',
        role: 'assistant',
        content,
        reasoning: '',
        attemptId: ATTEMPT_ID,
        createdAt: 2,
      },
    ],
    attempt: {
      attemptId: ATTEMPT_ID,
      state: 'in_flight',
      cursor: { epoch: 'attempt-epoch', sequence },
      cancelRequested: false,
      usage: null,
      errorCode: null,
    },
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
      return CATALOG;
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
      return CATALOG;
    },
  });
  await assert.rejects(
    createGatewayModelClient(noCatalog).getCatalog(),
    /model_catalog_unavailable/,
  );
  assert.equal(requests, 0);
});

test('real model client sends operation-backed chat lifecycle and recovers without transport metadata', async () => {
  const calls: Array<{
    method: string;
    params: Readonly<Record<string, unknown>>;
    operationId?: string;
  }> = [];
  const source = readySource({
    request: async (method, params, options) => {
      calls.push({ method, params, ...(options?.operationId ? { operationId: options.operationId } : {}) });
      if (method === 'models.catalog') return CATALOG;
      if (method === 'models.chat.create') return operationReceipt('model_chat', CHAT_ID);
      if (method === 'models.chat.send') {
        assert.equal(options?.operationId, OP_SEND);
        return operationReceipt('model_attempt', ATTEMPT_ID, 'accepted');
      }
      if (method === 'models.chat.cancel') {
        return operationReceipt('model_attempt', ATTEMPT_ID);
      }
      if (method === 'models.chat.recover') return snapshot('partial', 4);
      throw new Error(`unexpected ${method}`);
    },
  });
  const client = createGatewayModelClient(source);

  assert.equal((await client.getCatalog()).models[0]?.available, true);
  assert.deepEqual(await client.createChat({ assistantId: null }), { chatId: CHAT_ID });
  const sent = await client.send({
    operationId: OP_SEND,
    chatId: CHAT_ID,
    endpointId: ENDPOINT_ID,
    modelId: 'local-model',
    assistantId: null,
    content: 'hello',
  });
  assert.equal(sent.attempt.attemptId, ATTEMPT_ID);
  assert.equal(sent.attempt.cursor.sequence, 4);
  await client.cancel({ chatId: CHAT_ID, attemptId: ATTEMPT_ID });
  assert.equal((await client.recover({
    chatId: CHAT_ID,
    attemptId: ATTEMPT_ID,
    cursor: { epoch: 'attempt-epoch', sequence: 1 },
  })).messages.at(-1)?.content, 'partial');

  const createCall = calls.find((call) => call.method === 'models.chat.create');
  const sendCall = calls.find((call) => call.method === 'models.chat.send');
  const cancelCall = calls.find((call) => call.method === 'models.chat.cancel');
  assert.match(createCall?.operationId ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(sendCall?.operationId, OP_SEND);
  assert.match(cancelCall?.operationId ?? '', /^[0-9a-f-]{36}$/);
  assert.notEqual(createCall?.operationId, cancelCall?.operationId);
  assert.equal(calls.filter((call) => call.method === 'models.chat.recover').length, 2);
  const serialized = JSON.stringify(calls);
  for (const forbidden of ['baseUrl', 'credential', 'authorization', 'systemPrompt', 'apiKey']) {
    assert.equal(serialized.includes(forbidden), false);
  }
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
      if (method === 'models.catalog') return CATALOG;
      if (method === 'models.chat.create') return operationReceipt('model_chat', CHAT_ID);
      if (method === 'models.chat.send') {
        sendCalls += 1;
        return operationReceipt('model_attempt', ATTEMPT_ID, 'accepted');
      }
      if (method === 'models.chat.recover') {
        recoverCalls += 1;
        return snapshot(recoverCalls === 1 ? '' : 'recovered', recoverSequence);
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
