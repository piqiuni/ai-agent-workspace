import assert from 'node:assert/strict';
import test from 'node:test';
import { MobileModelController } from '../src/features/models/modelController';
import type {
  MobileModelGatewayClient,
  MobileModelMessage,
  ModelCursor,
  ModelRecoverySnapshot,
  ModelSendResult,
  ModelStreamEvent,
  ModelStreamSubscription,
  PublicModelCatalog,
} from '../src/features/models/types';

const OP_HELLO = '11111111-1111-4111-8111-111111111111';
const OP_GAP = '22222222-2222-4222-8222-222222222222';
const OP_CANCEL = '33333333-3333-4333-8333-333333333333';
const OP_CANCEL_FAILURE = '44444444-4444-4444-8444-444444444444';
const OP_CATALOG_BLOCKED = '55555555-5555-4555-8555-555555555555';
const OP_UNKNOWN = '66666666-6666-4666-8666-666666666666';

async function settle(): Promise<void> {
  for (let index = 0; index < 10; index += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

const CATALOG: PublicModelCatalog = {
  models: [
    {
      key: 'endpoint-1::gpt-test',
      endpointId: 'endpoint-1',
      modelId: 'gpt-test',
      displayName: 'Work model',
      protocol: 'openai-compatible-chat',
      available: true,
      streaming: 'supported',
      toolCalling: 'supported',
      imageInput: 'unknown',
    },
    {
      key: 'endpoint-1::sync-only',
      endpointId: 'endpoint-1',
      modelId: 'sync-only',
      displayName: 'Sync only',
      protocol: 'anthropic-messages',
      available: true,
      streaming: 'unknown',
      toolCalling: 'unsupported',
      imageInput: 'unsupported',
    },
  ],
  assistants: [
    {
      id: 'assistant-1',
      displayName: 'Reviewer',
      defaultModelKey: 'endpoint-1::gpt-test',
      defaultModelLabel: 'Endpoint / gpt-test',
    },
  ],
};

function cursor(sequence: number, epoch = 'attempt-epoch'): ModelCursor {
  return { epoch, sequence };
}

function messages(content = ''): MobileModelMessage[] {
  return [
    {
      id: 'message-user',
      role: 'user',
      content: 'hello',
      reasoning: '',
      attemptId: null,
      createdAt: 1,
    },
    {
      id: 'message-assistant',
      role: 'assistant',
      content,
      reasoning: '',
      attemptId: 'attempt-1',
      createdAt: 2,
    },
  ];
}

function requestResult(sequence = 1): ModelSendResult {
  return {
    chatId: 'chat-1',
    messages: messages(),
    attempt: {
      attemptId: 'attempt-1',
      state: 'in_flight',
      cursor: cursor(sequence),
      cancelRequested: false,
      usage: null,
      errorCode: null,
    },
  };
}

class FakeModelClient implements MobileModelGatewayClient {
  catalog: PublicModelCatalog = CATALOG;
  readonly createCalls: Array<{ assistantId: string | null }> = [];
  readonly sendCalls: Array<Parameters<MobileModelGatewayClient['send']>[0]> = [];
  readonly streamCalls: Array<Parameters<MobileModelGatewayClient['stream']>[0]> = [];
  readonly recoverCalls: Array<Parameters<MobileModelGatewayClient['recover']>[0]> = [];
  readonly cancelCalls: Array<{ chatId: string; attemptId: string }> = [];
  sendQueue: ModelSendResult[] = [requestResult()];
  recoverQueue: ModelRecoverySnapshot[] = [];
  cancelError: Error | null = null;
  subscriptionCloseCalls = 0;
  onEvent: ((event: ModelStreamEvent) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  async getCatalog(): Promise<PublicModelCatalog> {
    return this.catalog;
  }

  async createChat(input: { assistantId: string | null }): Promise<{ chatId: string }> {
    this.createCalls.push(input);
    return { chatId: 'chat-1' };
  }

  async send(
    input: Parameters<MobileModelGatewayClient['send']>[0],
  ): Promise<ModelSendResult> {
    this.sendCalls.push(input);
    const next = this.sendQueue.shift();
    if (!next) throw new Error('missing send');
    return next;
  }

  async stream(
    input: Parameters<MobileModelGatewayClient['stream']>[0],
  ): Promise<ModelStreamSubscription> {
    this.streamCalls.push(input);
    this.onEvent = input.onEvent;
    this.onDisconnect = input.onDisconnect;
    return {
      close: () => {
        this.subscriptionCloseCalls += 1;
      },
    };
  }

  async cancel(input: { chatId: string; attemptId: string }): Promise<void> {
    this.cancelCalls.push(input);
    if (this.cancelError) throw this.cancelError;
  }

  async recover(
    input: Parameters<MobileModelGatewayClient['recover']>[0],
  ): Promise<ModelRecoverySnapshot> {
    this.recoverCalls.push(input);
    const next = this.recoverQueue.shift();
    if (!next) throw new Error('missing recovery');
    return next;
  }
}

test('mobile model catalog selects only explicitly streaming models and preserves public capability states', async () => {
  const client = new FakeModelClient();
  const controller = new MobileModelController(client);
  await controller.start();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().selectedModelKey, 'endpoint-1::gpt-test');
  assert.equal(controller.getState().selectedAssistantId, 'assistant-1');
  assert.equal(controller.getState().catalog.models[0]?.toolCalling, 'supported');
  assert.equal(controller.getState().catalog.models[0]?.imageInput, 'unknown');
  assert.equal(controller.selectModel('endpoint-1::sync-only'), false);
  assert.equal(controller.selectModel('missing'), false);
  assert.equal(controller.getState().selectedModelKey, 'endpoint-1::gpt-test');
  assert.equal(controller.selectAssistant(null), true);
  assert.equal(controller.getState().selectedAssistantId, null);
  await controller.dispose();
});

test('mobile model stream appends text and reasoning once, reports usage and finishes authoritatively', async () => {
  const client = new FakeModelClient();
  const controller = new MobileModelController(client);
  await controller.start();
  assert.equal(await controller.send({ operationId: OP_HELLO, content: 'hello' }), true);
  assert.equal(controller.getState().phase, 'streaming');
  assert.equal(client.createCalls.length, 1);
  assert.equal(client.sendCalls.length, 1);
  assert.deepEqual(Object.keys(client.sendCalls[0]!).sort(), [
    'assistantId',
    'chatId',
    'content',
    'endpointId',
    'modelId',
    'operationId',
  ]);
  assert.equal(JSON.stringify(client.sendCalls[0]).includes('baseUrl'), false);
  assert.equal(JSON.stringify(client.sendCalls[0]).includes('key='), false);

  client.onEvent?.({
    type: 'reasoning_delta',
    attemptId: 'attempt-1',
    cursor: cursor(2),
    delta: 'checking',
  });
  client.onEvent?.({
    type: 'text_delta',
    attemptId: 'attempt-1',
    cursor: cursor(3),
    delta: 'hello',
  });
  client.onEvent?.({
    type: 'text_delta',
    attemptId: 'attempt-1',
    cursor: cursor(3),
    delta: ' duplicate',
  });
  client.onEvent?.({
    type: 'usage',
    attemptId: 'attempt-1',
    cursor: cursor(4),
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
  });
  client.onEvent?.({
    type: 'finish',
    attemptId: 'attempt-1',
    cursor: cursor(5),
    state: 'completed',
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    errorCode: null,
  });
  const assistant = controller.getState().messages.find((message) => message.role === 'assistant');
  assert.equal(assistant?.content, 'hello');
  assert.equal(assistant?.reasoning, 'checking');
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().attempt?.state, 'completed');
  assert.equal(controller.getState().attempt?.cursor.sequence, 5);
  assert.equal(controller.getState().attempt?.usage?.totalTokens, 5);
  await controller.dispose();
});

test('mobile model controller rejects legacy operation IDs before any send', async () => {
  const client = new FakeModelClient();
  const controller = new MobileModelController(client);
  await controller.start();

  assert.equal(
    await controller.send({ operationId: 'mobile-chat-legacy', content: 'hello' }),
    false,
  );
  assert.equal(client.sendCalls.length, 0);
  assert.equal(controller.getState().phase, 'ready');
  await controller.dispose();
});

test('mobile model controller never replays an unknown write with a fresh operation ID', async () => {
  const client = new FakeModelClient();
  client.send = async (input) => {
    client.sendCalls.push(input);
    throw new Error('connection dropped after dispatch');
  };
  const controller = new MobileModelController(client);
  await controller.start();

  assert.equal(await controller.send({ operationId: OP_UNKNOWN, content: 'hello' }), false);
  assert.equal(client.sendCalls.length, 1);
  assert.equal(client.sendCalls[0]?.operationId, OP_UNKNOWN);
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'model_send_outcome_unknown');

  assert.equal(
    await controller.send({
      operationId: '77777777-7777-4777-8777-777777777777',
      content: 'hello again',
    }),
    false,
  );
  assert.equal(client.sendCalls.length, 1);
  await controller.dispose();
});

test('mobile model cursor gap and disconnect recover by cursor without repeating the billing send', async () => {
  const client = new FakeModelClient();
  client.recoverQueue.push(
    {
      chatId: 'chat-1',
      messages: messages('AB'),
      attempt: {
        attemptId: 'attempt-1',
        state: 'in_flight',
        cursor: cursor(5),
        cancelRequested: false,
        usage: null,
        errorCode: null,
      },
    },
    {
      chatId: 'chat-1',
      messages: messages('ABC'),
      attempt: {
        attemptId: 'attempt-1',
        state: 'in_flight',
        cursor: cursor(7),
        cancelRequested: false,
        usage: null,
        errorCode: null,
      },
    },
  );
  const controller = new MobileModelController(client);
  await controller.start();
  await controller.send({ operationId: OP_GAP, content: 'hello' });
  client.onEvent?.({
    type: 'text_delta',
    attemptId: 'attempt-1',
    cursor: cursor(2),
    delta: 'A',
  });
  client.onEvent?.({
    type: 'text_delta',
    attemptId: 'attempt-1',
    cursor: cursor(4),
    delta: 'lost',
  });
  await settle();
  assert.equal(client.sendCalls.length, 1);
  assert.equal(client.recoverCalls.length, 1);
  assert.deepEqual(client.recoverCalls[0]?.cursor, cursor(2));
  assert.deepEqual(controller.getState().recoveredFromCursor, cursor(2));
  assert.equal(
    controller.getState().messages.find((message) => message.role === 'assistant')?.content,
    'AB',
  );
  assert.deepEqual(client.streamCalls.at(-1)?.cursor, cursor(5));

  client.onEvent?.({
    type: 'text_delta',
    attemptId: 'attempt-1',
    cursor: cursor(6),
    delta: 'C',
  });
  client.onDisconnect?.();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(
    controller.getState().messages.find((message) => message.role === 'assistant')?.content,
    'ABC',
  );
  assert.equal(client.sendCalls.length, 1);

  assert.equal(await controller.resume(), true);
  await settle();
  assert.equal(client.sendCalls.length, 1);
  assert.equal(client.recoverCalls.length, 2);
  assert.deepEqual(client.recoverCalls[1]?.cursor, cursor(6));
  assert.deepEqual(client.streamCalls.at(-1)?.cursor, cursor(7));
  client.onEvent?.({
    type: 'finish',
    attemptId: 'attempt-1',
    cursor: cursor(8),
    state: 'completed',
    usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
    errorCode: null,
  });
  assert.equal(controller.getState().attempt?.state, 'completed');
  await controller.dispose();
});

test('mobile model cancel is sent once and an unconfirmed cancel never retries automatically', async () => {
  const client = new FakeModelClient();
  const controller = new MobileModelController(client);
  await controller.start();
  await controller.send({ operationId: OP_CANCEL, content: 'hello' });
  assert.equal(await controller.cancel(), true);
  assert.equal(await controller.cancel(), false);
  assert.equal(client.cancelCalls.length, 1);
  assert.equal(controller.getState().cancelRequested, true);
  client.onEvent?.({
    type: 'finish',
    attemptId: 'attempt-1',
    cursor: cursor(2),
    state: 'canceled',
    usage: null,
    errorCode: null,
  });
  assert.equal(controller.getState().attempt?.state, 'canceled');
  assert.equal(controller.getState().cancelRequested, false);
  await controller.dispose();

  const failingClient = new FakeModelClient();
  failingClient.cancelError = new Error('offline');
  const failing = new MobileModelController(failingClient);
  await failing.start();
  await failing.send({ operationId: OP_CANCEL_FAILURE, content: 'hello' });
  assert.equal(await failing.cancel(), false);
  assert.equal(failingClient.cancelCalls.length, 1);
  assert.equal(failing.getState().errorCode, 'cancel_unconfirmed');
  assert.equal(failing.getState().cancelRequested, true);
  await failing.dispose();
});

test('mobile model catalog rejects leaked secrets or transport metadata before displaying it', async () => {
  const leaked = {
    models: [
      {
        ...CATALOG.models[0],
        baseUrl: 'https://provider.invalid/v1',
      },
    ],
    assistants: [],
  } as unknown as PublicModelCatalog;
  const client = new FakeModelClient();
  client.catalog = leaked;
  const controller = new MobileModelController(client);
  await controller.start();
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'model_catalog_invalid');
  assert.deepEqual(controller.getState().catalog.models, []);
  assert.equal(
    await controller.send({ operationId: OP_CATALOG_BLOCKED, content: 'hello' }),
    false,
  );
  assert.equal(client.sendCalls.length, 0);
  await controller.dispose();
});
