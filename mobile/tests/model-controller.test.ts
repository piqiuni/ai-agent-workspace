import assert from 'node:assert/strict';
import test from 'node:test';
import { ModelOperationRejectedError } from '../src/features/models/modelOperationErrors';
import { MobileModelController } from '../src/features/models/modelController';
import type {
  MobileModelDispatchSendResult,
  MobileModelGatewayClient,
  MobileModelMessage,
  ModelCursor,
  ModelOperationResolution,
  ModelRecoverySnapshot,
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
const OP_NOT_SEEN = '77777777-7777-4777-8777-777777777777';
const OP_DELAYED = '88888888-8888-4888-8888-888888888888';
const OP_REJECTED = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OP_RETRY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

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

function requestResult(sequence = 1, content = ''): ModelRecoverySnapshot {
  return {
    chatId: 'chat-1',
    messages: messages(content),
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
  readonly prepareCalls: Array<Parameters<MobileModelGatewayClient['preparePrompt']>[0]> = [];
  readonly createCalls: Array<Parameters<MobileModelGatewayClient['createChat']>[0]> = [];
  readonly dispatchCalls: Array<Parameters<MobileModelGatewayClient['dispatchSend']>[0]> = [];
  readonly resolveCalls: Array<{ operationId: string }> = [];
  readonly streamCalls: Array<Parameters<MobileModelGatewayClient['stream']>[0]> = [];
  readonly recoverCalls: Array<Parameters<MobileModelGatewayClient['recover']>[0]> = [];
  readonly cancelCalls: Array<{ chatId: string; attemptId: string }> = [];
  dispatchQueue: MobileModelDispatchSendResult[] = [
    { chatId: 'chat-1', attemptId: 'attempt-1' },
  ];
  recoverQueue: ModelRecoverySnapshot[] = [requestResult()];
  resolveQueue: ModelOperationResolution[] = [];
  dispatchError: Error | null = null;
  prepareError: Error | null = null;
  cancelError: Error | null = null;
  subscriptionCloseCalls = 0;
  onEvent: ((event: ModelStreamEvent) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  async getCatalog(): Promise<PublicModelCatalog> {
    return this.catalog;
  }

  async preparePrompt(input: Parameters<MobileModelGatewayClient['preparePrompt']>[0]) {
    this.prepareCalls.push(input);
    if (this.prepareError) throw this.prepareError;
  }

  async createChat(input: Parameters<MobileModelGatewayClient['createChat']>[0]) {
    this.createCalls.push(input);
    return { chatId: 'chat-1' };
  }

  async dispatchSend(input: Parameters<MobileModelGatewayClient['dispatchSend']>[0]) {
    this.dispatchCalls.push(input);
    if (this.dispatchError) throw this.dispatchError;
    const next = this.dispatchQueue.shift();
    if (!next) throw new Error('missing dispatch');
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

  async resolveOperation(input: { operationId: string }): Promise<ModelOperationResolution> {
    this.resolveCalls.push(input);
    return (
      this.resolveQueue.shift() ?? {
        operationId: input.operationId,
        state: 'not_seen',
        resultRef: null,
        errorCode: null,
      }
    );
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
  assert.equal(client.prepareCalls.length, 1);
  assert.equal(client.prepareCalls[0]?.chunks.map((chunk) => chunk.content).join(''), 'hello');
  assert.equal(client.createCalls.length, 1);
  assert.equal(client.dispatchCalls.length, 1);
  assert.deepEqual(Object.keys(client.dispatchCalls[0]!).sort(), [
    'assistantId',
    'chatId',
    'endpointId',
    'modelId',
    'operationId',
    'promptId',
  ]);
  assert.equal(JSON.stringify(client.dispatchCalls[0]).includes('baseUrl'), false);
  assert.equal(JSON.stringify(client.dispatchCalls[0]).includes('key='), false);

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
  assert.equal(client.prepareCalls.length, 0);
  assert.equal(client.dispatchCalls.length, 0);
  assert.equal(controller.getState().phase, 'ready');
  await controller.dispose();
});

test('ambiguous dispatch resumes the same operation receipt without a second chat send', async () => {
  const client = new FakeModelClient();
  client.dispatchError = new Error('connection dropped after dispatch');
  client.resolveQueue.push({
    operationId: OP_UNKNOWN,
    state: 'accepted',
    resultRef: { kind: 'model_attempt', id: 'attempt-1' },
    errorCode: null,
  });
  client.recoverQueue = [requestResult(4)];
  const controller = new MobileModelController(client);
  await controller.start();

  assert.equal(await controller.send({ operationId: OP_UNKNOWN, content: 'hello' }), false);
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(client.dispatchCalls[0]?.operationId, OP_UNKNOWN);
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'model_send_outcome_unknown');
  assert.equal(controller.getState().pendingOperation?.operationId, OP_UNKNOWN);
  assert.equal(
    await controller.send({
      operationId: '99999999-9999-4999-8999-999999999999',
      content: 'hello again',
    }),
    false,
  );
  assert.equal(client.dispatchCalls.length, 1);

  assert.equal(await controller.resume(), true);
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(client.resolveCalls[0]?.operationId, OP_UNKNOWN);
  assert.equal(controller.getState().attempt?.attemptId, 'attempt-1');
  assert.equal(controller.getState().attempt?.cursor.sequence, 4);
  assert.equal(controller.getState().pendingOperation, null);
  assert.equal(controller.getState().confirmedSendOperationId, OP_UNKNOWN);
  await controller.dispose();
});

test('operations.status not_seen clears only the journal and never auto-dispatches', async () => {
  const client = new FakeModelClient();
  client.dispatchError = new Error('connection dropped before dispatch');
  const controller = new MobileModelController(client);
  await controller.start();
  assert.equal(await controller.send({ operationId: OP_NOT_SEEN, content: 'hello' }), false);
  assert.equal(client.dispatchCalls.length, 1);

  assert.equal(await controller.resume(), true);
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(client.resolveCalls[0]?.operationId, OP_NOT_SEEN);
  assert.equal(controller.getState().pendingOperation, null);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().attempt, null);
  await controller.dispose();
});

test('deterministic rejected operations clear the journal without outcome_unknown', async () => {
  const prepareClient = new FakeModelClient();
  prepareClient.prepareError = new ModelOperationRejectedError('busy');
  const prepareController = new MobileModelController(prepareClient);
  await prepareController.start();
  assert.equal(
    await prepareController.send({ operationId: OP_REJECTED, content: 'hello' }),
    false,
  );
  assert.equal(prepareClient.prepareCalls.length, 1);
  assert.equal(prepareClient.createCalls.length, 0);
  assert.equal(prepareClient.dispatchCalls.length, 0);
  assert.equal(prepareController.getState().phase, 'ready');
  assert.equal(prepareController.getState().errorCode, 'model_send_rejected');
  assert.equal(prepareController.getState().pendingOperation, null);
  assert.equal(prepareController.getState().confirmedSendOperationId, null);

  prepareClient.prepareError = null;
  assert.equal(
    await prepareController.send({ operationId: OP_RETRY, content: 'edited hello' }),
    true,
  );
  assert.equal(prepareClient.prepareCalls.length, 2);
  assert.equal(prepareClient.createCalls.length, 1);
  assert.equal(prepareClient.dispatchCalls[0]?.operationId, OP_RETRY);
  await prepareController.dispose();

  const dispatchClient = new FakeModelClient();
  dispatchClient.dispatchError = new ModelOperationRejectedError('conflict');
  const dispatchController = new MobileModelController(dispatchClient);
  await dispatchController.start();
  assert.equal(
    await dispatchController.send({ operationId: OP_REJECTED, content: 'hello' }),
    false,
  );
  assert.equal(dispatchClient.dispatchCalls.length, 1);
  assert.equal(dispatchController.getState().phase, 'ready');
  assert.equal(dispatchController.getState().errorCode, 'model_send_rejected');
  assert.equal(dispatchController.getState().pendingOperation, null);

  dispatchClient.dispatchError = null;
  assert.equal(
    await dispatchController.send({ operationId: OP_RETRY, content: 'second try' }),
    true,
  );
  assert.equal(dispatchClient.dispatchCalls.length, 2);
  assert.equal(dispatchClient.dispatchCalls[1]?.operationId, OP_RETRY);
  assert.equal(dispatchClient.createCalls.length, 1);
  await dispatchController.dispose();
});

test('recovered rejected operations return to ready for a new explicit send', async () => {
  const client = new FakeModelClient();
  client.dispatchError = new Error('connection dropped before dispatch receipt');
  client.resolveQueue.push({
    operationId: OP_REJECTED,
    state: 'rejected',
    resultRef: null,
    errorCode: 'conflict',
  });
  const controller = new MobileModelController(client);
  await controller.start();

  assert.equal(await controller.send({ operationId: OP_REJECTED, content: 'hello' }), false);
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().pendingOperation?.operationId, OP_REJECTED);

  assert.equal(await controller.resume(), false);
  assert.equal(client.resolveCalls[0]?.operationId, OP_REJECTED);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().errorCode, 'model_send_rejected');
  assert.equal(controller.getState().pendingOperation, null);
  assert.equal(controller.getState().attempt, null);

  client.dispatchError = null;
  assert.equal(
    await controller.send({ operationId: OP_RETRY, content: 'new intent' }),
    true,
  );
  assert.equal(client.dispatchCalls.length, 2);
  assert.equal(client.dispatchCalls[1]?.operationId, OP_RETRY);
  await controller.dispose();
});

test('recovered prompt rejection clears staging without dispatch and exposes the rejection', async () => {
  const client = new FakeModelClient();
  client.prepareError = new Error('connection dropped before prompt receipt');
  const controller = new MobileModelController(client);
  await controller.start();

  assert.equal(await controller.send({ operationId: OP_REJECTED, content: 'hello' }), false);
  const pending = controller.getState().pendingOperation;
  assert.equal(pending?.phase, 'prompt');
  assert.ok(pending);
  const chunkOperationId = pending.promptChunks[0]!.operationId;
  client.resolveQueue.push({
    operationId: chunkOperationId,
    state: 'rejected',
    resultRef: null,
    errorCode: 'busy',
  });
  assert.equal(client.dispatchCalls.length, 0);

  assert.equal(await controller.resume(), false);
  assert.equal(client.resolveCalls.length, 1);
  assert.equal(client.resolveCalls[0]?.operationId, chunkOperationId);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().errorCode, 'model_send_rejected');
  assert.equal(controller.getState().pendingOperation, null);
  assert.equal(client.dispatchCalls.length, 0);
  await controller.dispose();
});

test('in-progress operations poll with bounded backoff and recover without redispatch', async () => {
  const client = new FakeModelClient();
  client.dispatchError = new Error('connection dropped before dispatch receipt');
  const delays: number[] = [];
  let elapsed = 0;
  const controller = new MobileModelController(client, {
    pollDelaysMs: [100, 200, 400],
    sleep: async (delayMs) => {
      delays.push(delayMs);
      elapsed += delayMs;
    },
  });
  await controller.start();
  assert.equal(await controller.send({ operationId: OP_UNKNOWN, content: 'hello' }), false);
  client.resolveQueue.push(
    { operationId: OP_UNKNOWN, state: 'in_progress', resultRef: null, errorCode: null },
    { operationId: OP_UNKNOWN, state: 'in_progress', resultRef: null, errorCode: null },
    {
      operationId: OP_UNKNOWN,
      state: 'accepted',
      resultRef: { kind: 'model_attempt', id: 'attempt-1' },
      errorCode: null,
    },
  );

  assert.equal(await controller.resume(), true);
  assert.deepEqual(delays, [100, 200]);
  assert.equal(elapsed, 300);
  assert.equal(client.resolveCalls.length, 3);
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(controller.getState().attempt?.attemptId, 'attempt-1');
  assert.equal(controller.getState().pendingOperation, null);
  await controller.dispose();
});

test('exhausted in-progress polling becomes an explicit locked manual-check state', async () => {
  const client = new FakeModelClient();
  client.dispatchError = new Error('connection dropped before dispatch receipt');
  const controller = new MobileModelController(client, {
    pollDelaysMs: [10, 20],
    sleep: async () => undefined,
  });
  await controller.start();
  assert.equal(await controller.send({ operationId: OP_UNKNOWN, content: 'hello' }), false);
  client.resolveQueue.push(
    { operationId: OP_UNKNOWN, state: 'in_progress', resultRef: null, errorCode: null },
    { operationId: OP_UNKNOWN, state: 'in_progress', resultRef: null, errorCode: null },
    { operationId: OP_UNKNOWN, state: 'in_progress', resultRef: null, errorCode: null },
  );

  assert.equal(await controller.resume(), false);
  assert.equal(client.resolveCalls.length, 3);
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'model_operation_in_progress');
  assert.equal(controller.getState().pendingOperation?.operationId, OP_UNKNOWN);
  assert.equal(client.dispatchCalls.length, 1);

  client.resolveQueue.push({
    operationId: OP_UNKNOWN,
    state: 'accepted',
    resultRef: { kind: 'model_attempt', id: 'attempt-1' },
    errorCode: null,
  });
  assert.equal(await controller.resume(), true);
  assert.equal(client.resolveCalls.length, 4);
  assert.equal(client.dispatchCalls.length, 1);
  await controller.dispose();
});

test('disconnect reconnect deduplicates polling and dispose cancels the pending wait', async () => {
  const client = new FakeModelClient();
  client.dispatchError = new Error('connection dropped before dispatch receipt');
  let sleepStarted = (): void => undefined;
  const started = new Promise<void>((resolve) => {
    sleepStarted = resolve;
  });
  const controller = new MobileModelController(client, {
    pollDelaysMs: [1_000],
    sleep: async (_delayMs, signal) =>
      new Promise<void>((_resolve, reject) => {
        sleepStarted();
        signal.addEventListener('abort', () => reject(new Error('poll_aborted')), {
          once: true,
        });
      }),
  });
  await controller.start();
  assert.equal(await controller.send({ operationId: OP_UNKNOWN, content: 'hello' }), false);
  client.resolveQueue.push({
    operationId: OP_UNKNOWN,
    state: 'in_progress',
    resultRef: null,
    errorCode: null,
  });

  const first = controller.resume();
  await started;
  const reconnected = controller.resume();
  await controller.dispose();
  assert.equal(await first, false);
  assert.equal(await reconnected, false);
  assert.equal(controller.getState().phase, 'disposed');
  assert.equal(client.resolveCalls.length, 1);
  assert.equal(client.dispatchCalls.length, 1);
});

test('mobile model cursor gap and delayed provider reconnect recover without repeating the billing send', async () => {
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
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(client.recoverCalls.length, 2);
  assert.deepEqual(client.recoverCalls[1]?.cursor, cursor(2));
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
  assert.equal(client.dispatchCalls.length, 1);

  assert.equal(await controller.resume(), true);
  await settle();
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(client.recoverCalls.length, 3);
  assert.deepEqual(client.recoverCalls[2]?.cursor, cursor(6));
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

test('delayed provider stream reconnect recovers the same attempt and cursor', async () => {
  const client = new FakeModelClient();
  client.recoverQueue = [
    requestResult(1),
    {
      ...requestResult(4, 'late'),
    },
  ];
  const controller = new MobileModelController(client);
  await controller.start();
  await controller.send({ operationId: OP_DELAYED, content: 'wait' });
  assert.equal(client.dispatchCalls.length, 1);
  client.onDisconnect?.();
  assert.equal(controller.getState().phase, 'offline');

  assert.equal(await controller.resume(), true);
  assert.equal(client.dispatchCalls.length, 1);
  assert.equal(client.recoverCalls.at(-1)?.attemptId, 'attempt-1');
  assert.deepEqual(client.streamCalls.at(-1)?.cursor, cursor(4));
  assert.equal(
    controller.getState().messages.find((message) => message.role === 'assistant')?.content,
    'late',
  );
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
  assert.equal(client.dispatchCalls.length, 0);
  await controller.dispose();
});
