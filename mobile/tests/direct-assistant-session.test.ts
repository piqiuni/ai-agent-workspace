import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  GatewaySource,
  GatewaySourceRealReady,
} from '../src/features/connect';
import {
  DirectAssistantSession,
  type DirectAssistantClientHandle,
} from '../src/features/models/directAssistantSession';
import { MobileModelController } from '../src/features/models/modelController';
import type {
  MobileModelGatewayClient,
  ModelRecoverySnapshot,
  ModelStreamEvent,
  ModelStreamSubscription,
  PublicModelCatalog,
} from '../src/features/models/types';

const GATEWAY_ID = 'gw:v1:real';
const DEVICE_ID = 'dev:v1:real';
const CHAT_ID = 'chat:v1:22222222-2222-4222-8222-222222222222';
const ATTEMPT_ID = 'ma:v1:33333333-3333-4333-8333-333333333333';
const OP_SEND = '11111111-1111-4111-8111-111111111111';

const CATALOG: PublicModelCatalog = {
  models: [
    {
      key: 'endpoint-1::local-model',
      endpointId: 'endpoint-1',
      modelId: 'local-model',
      displayName: 'Local model',
      protocol: 'openai-compatible-chat',
      available: true,
      streaming: 'supported',
      toolCalling: 'unknown',
      imageInput: 'unsupported',
    },
  ],
  assistants: [],
};

function readySource(epoch: string, gatewayId = GATEWAY_ID, deviceId = DEVICE_ID): GatewaySourceRealReady {
  return {
    mode: 'real-ready',
    gateway: {
      id: gatewayId,
      displayName: 'Windows Gateway',
      keyFingerprint: 'a'.repeat(64),
    },
    deviceId,
    connection: {
      gatewayId,
      deviceId,
      connectionId: `conn-${epoch}`,
      connectionEpoch: epoch,
      capabilitySetDigest: 'b'.repeat(64),
      protocolVersion: 1,
      gatewayVersion: '0.1.73',
      routeKind: 'relay',
      authenticatedAt: 1,
    },
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'gw-real/dev-real',
    subscribeInvalidation: () => () => undefined,
    request: async () => {
      throw new Error('not used by session fake');
    },
    openStream: async () => {
      throw new Error('not used by session fake');
    },
  };
}

function notReadySource(gatewayId = GATEWAY_ID, deviceId = DEVICE_ID): GatewaySource {
  return {
    mode: 'real-not-ready',
    reason: 'offline',
    error: null,
    gateway: {
      id: gatewayId,
      displayName: 'Windows Gateway',
      keyFingerprint: 'a'.repeat(64),
    },
    deviceId,
    capabilities: [],
    cacheScope: { kind: 'do-not-persist', readOnly: true },
    instanceMarker: 'gw-real/dev-real',
    subscribeInvalidation: () => () => undefined,
  };
}

function snapshot(sequence: number, content = ''): ModelRecoverySnapshot {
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

class FakeHandle implements DirectAssistantClientHandle, MobileModelGatewayClient {
  readonly setSourceCalls: number[] = [];
  readonly clearSourceCalls: number[] = [];
  readonly dispatchCalls: Array<Parameters<MobileModelGatewayClient['dispatchSend']>[0]> = [];
  readonly recoverCalls: Array<Parameters<MobileModelGatewayClient['recover']>[0]> = [];
  connected = true;
  disconnect: (() => void) | null = null;
  recoverSequence = 4;

  setSource(_source: GatewaySourceRealReady): void {
    this.connected = true;
    this.setSourceCalls.push(this.setSourceCalls.length + 1);
  }

  clearSource(): void {
    this.connected = false;
    this.clearSourceCalls.push(this.clearSourceCalls.length + 1);
  }

  async getCatalog(): Promise<PublicModelCatalog> {
    return CATALOG;
  }

  async preparePrompt() {}

  async createChat() {
    return { chatId: CHAT_ID };
  }

  async dispatchSend(input: Parameters<MobileModelGatewayClient['dispatchSend']>[0]) {
    this.dispatchCalls.push(input);
    return { chatId: CHAT_ID, attemptId: ATTEMPT_ID };
  }

  async stream(
    input: Parameters<MobileModelGatewayClient['stream']>[0],
  ): Promise<ModelStreamSubscription> {
    this.disconnect = input.onDisconnect;
    return { close: async () => undefined };
  }

  async cancel() {}

  async recover(input: Parameters<MobileModelGatewayClient['recover']>[0]) {
    this.recoverCalls.push(input);
    return snapshot(this.recoverSequence, this.recoverCalls.length === 1 ? '' : 'recovered');
  }

  async resolveOperation(input: { operationId: string }) {
    return {
      operationId: input.operationId,
      state: 'not_seen' as const,
      resultRef: null,
      errorCode: null,
    };
  }
}

async function waitForPhase(
  controller: MobileModelController,
  phase: string,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (controller.getState().phase !== phase) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

test('DirectAssistantSession keeps one controller and attempt journal across reconnect epochs', async () => {
  const handle = new FakeHandle();
  let created = 0;
  const session = new DirectAssistantSession({
    createReal: (source) => {
      created += 1;
      handle.setSource(source);
      return handle;
    },
  });

  const controller = session.sync(readySource('epoch-1'));
  assert.ok(controller);
  await waitForPhase(controller, 'ready', 'initial catalog');
  assert.equal(created, 1);
  assert.equal(await controller.send({ operationId: OP_SEND, content: 'hello' }), true);
  assert.equal(handle.dispatchCalls.length, 1);
  assert.equal(controller.getState().chatId, CHAT_ID);
  assert.equal(controller.getState().attempt?.attemptId, ATTEMPT_ID);

  handle.disconnect?.();
  assert.equal(session.sync(notReadySource()), controller);
  assert.equal(handle.clearSourceCalls.length, 1);
  assert.equal(controller.getState().phase, 'offline');
  const preservedCursor = controller.getState().attempt?.cursor;

  handle.recoverSequence = 7;
  assert.equal(session.sync(readySource('epoch-2')), controller);
  await waitForPhase(controller, 'streaming', 'reconnected attempt recovery');
  assert.equal(created, 1);
  assert.equal(handle.setSourceCalls.length, 2);
  assert.equal(handle.dispatchCalls.length, 1);
  assert.equal(handle.dispatchCalls[0]?.operationId, OP_SEND);
  assert.equal(handle.recoverCalls.length, 2);
  assert.equal(handle.recoverCalls[1]?.chatId, CHAT_ID);
  assert.equal(handle.recoverCalls[1]?.attemptId, ATTEMPT_ID);
  assert.deepEqual(handle.recoverCalls[1]?.cursor, preservedCursor);
  assert.equal(controller.getState().attempt?.cursor.sequence, 7);

  const replacement = session.sync(
    readySource('epoch-3', 'gw:v1:other', 'dev:v1:other'),
  );
  assert.notEqual(replacement, controller);
  await waitForPhase(controller, 'disposed', 'old controller disposal');
  session.dispose();
});
