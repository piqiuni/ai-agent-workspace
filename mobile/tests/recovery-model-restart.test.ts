import assert from 'node:assert/strict';
import test from 'node:test';

import type { GatewaySourceRealReady } from '../src/features/connect';
import {
  DirectAssistantSession,
  type DirectAssistantClientHandle,
} from '../src/features/models/directAssistantSession';
import { MobileModelController } from '../src/features/models/modelController';
import { ModelOperationRejectedError } from '../src/features/models/modelOperationErrors';
import { resolveModelOperationStatus } from '../src/features/models/modelPendingState';
import type {
  MobileModelGatewayClient,
  ModelOperationResolution,
  ModelRecoverySnapshot,
  PublicModelCatalog,
} from '../src/features/models/types';
import {
  createOperationRecoveryJournal,
  createModelPendingRecoveryJournal,
} from '../src/features/recovery';
import type { SecureKeyValueStore } from '../src/security/secureKeyValueStore';

const GATEWAY = 'gw:v1:11111111-1111-4111-8111-111111111111';
const DEVICE = 'dev:v1:22222222-2222-4222-8222-222222222222';
const USER_A = `usr:v1:${'a'.repeat(64)}`;
const USER_B = `usr:v1:${'b'.repeat(64)}`;
const GRANT_A = 'c'.repeat(64);
const GRANT_B = 'd'.repeat(64);
const OP = '33333333-3333-4333-8333-333333333333';
const OP_NEXT = '66666666-6666-4666-8666-666666666666';
const CHAT = 'chat:v1:44444444-4444-4444-8444-444444444444';
const ATTEMPT = 'attempt:v1:55555555-5555-4555-8555-555555555555';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const CATALOG: PublicModelCatalog = {
  models: [
    {
      key: 'endpoint::model',
      endpointId: 'endpoint',
      modelId: 'model',
      displayName: 'Isolated model',
      protocol: 'openai-compatible-chat',
      available: true,
      streaming: 'supported',
      toolCalling: 'unknown',
      imageInput: 'unknown',
    },
  ],
  assistants: [],
};

function memoryStorage(): SecureKeyValueStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key) {
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async deleteItem(key) {
      values.delete(key);
    },
  };
}

function readySource(input: {
  readonly userScope?: string;
  readonly grant?: string;
  readonly epoch?: string;
} = {}): GatewaySourceRealReady {
  const userScope = input.userScope ?? USER_A;
  const grant = input.grant ?? GRANT_A;
  const epoch = input.epoch ?? 'epoch-1';
  return {
    mode: 'real-ready',
    gateway: {
      id: GATEWAY,
      displayName: 'Isolated Gateway',
      keyFingerprint: 'e'.repeat(64),
    },
    deviceId: DEVICE,
    connection: {
      gatewayId: GATEWAY,
      deviceId: DEVICE,
      connectionId: `conn-${epoch}`,
      connectionEpoch: epoch,
      capabilitySetDigest: grant,
      userScope,
      protocolVersion: 1,
      gatewayVersion: '0.1.73-test',
      routeKind: 'relay',
      authenticatedAt: 1,
    },
    capabilities: [],
    cacheScope: {
      kind: 'trusted-read-only',
      gatewayId: GATEWAY,
      deviceId: DEVICE,
      connectionEpoch: epoch,
      userScope,
      readOnly: true,
    },
    instanceMarker: 'gw-test/dev-test/conn-test',
    subscribeInvalidation: () => () => undefined,
    request: async () => {
      throw new Error('not used');
    },
    openStream: async () => {
      throw new Error('not used');
    },
  };
}

function recoverySnapshot(): ModelRecoverySnapshot {
  return {
    chatId: CHAT,
    messages: [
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
        content: 'recovered',
        reasoning: '',
        attemptId: ATTEMPT,
        createdAt: 2,
      },
    ],
    attempt: {
      attemptId: ATTEMPT,
      state: 'completed',
      cursor: { epoch: ATTEMPT, sequence: 1 },
      cancelRequested: false,
      usage: null,
      errorCode: null,
    },
  };
}

class FakeHandle implements DirectAssistantClientHandle, MobileModelGatewayClient {
  readonly dispatchCalls: Array<Parameters<MobileModelGatewayClient['dispatchSend']>[0]> = [];
  readonly resolveCalls: Array<{ operationId: string }> = [];
  readonly resolveQueue: ModelOperationResolution[] = [];
  readonly recoverCalls: Array<Parameters<MobileModelGatewayClient['recover']>[0]> = [];
  connected = true;
  dispatchError: Error | null = null;
  dispatchGate: Promise<void> | null = null;

  setSource(): void {
    this.connected = true;
  }

  clearSource(): void {
    this.connected = false;
  }

  async getCatalog(): Promise<PublicModelCatalog> {
    return CATALOG;
  }

  prepareError: Error | null = null;

  async preparePrompt(
    _input: Parameters<MobileModelGatewayClient['preparePrompt']>[0],
  ): Promise<void> {
    if (this.prepareError) throw this.prepareError;
  }

  async createChat(): Promise<{ chatId: string }> {
    return { chatId: CHAT };
  }

  async dispatchSend(input: Parameters<MobileModelGatewayClient['dispatchSend']>[0]) {
    this.dispatchCalls.push(input);
    if (this.dispatchError) throw this.dispatchError;
    if (this.dispatchGate) await this.dispatchGate;
    return { chatId: CHAT, attemptId: ATTEMPT };
  }

  async stream() {
    return { close: async () => undefined };
  }

  async cancel(): Promise<void> {}

  async recover(input: Parameters<MobileModelGatewayClient['recover']>[0]) {
    this.recoverCalls.push(input);
    return recoverySnapshot();
  }

  async resolveOperation(input: { operationId: string }) {
    this.resolveCalls.push(input);
    return (
      this.resolveQueue.shift() ?? {
        operationId: input.operationId,
        state: 'outcome_unknown' as const,
        resultRef: null,
        errorCode: 'operation_outcome_unknown',
      }
    );
  }
}

async function waitForPhase(
  controller: MobileModelController,
  phase: string,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 1_500;
  while (controller.getState().phase !== phase) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

test('model journal is written before dispatch, survives app restart and recovers only through operations.status', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  let preparedBeforeJournal = false;
  const firstHandle = new FakeHandle();
  const originalPrepare = firstHandle.preparePrompt.bind(firstHandle);
  firstHandle.preparePrompt = async (input) => {
    await originalPrepare(input);
    const raw = [...storage.values.values()][0];
    const stored = raw ? (JSON.parse(raw) as { entries?: unknown[] }) : null;
    preparedBeforeJournal =
      stored?.entries?.length === 1 &&
      (stored.entries[0] as { state?: string }).state === 'pending';
  };
  firstHandle.dispatchError = new Error('connection dropped after dispatch');
  const firstSession = new DirectAssistantSession({
    createReal: (source) => {
      firstHandle.setSource();
      return firstHandle;
    },
    createJournal: (journalScope) =>
      createOperationRecoveryJournal(journalScope, { storage }),
    now: () => 1_800_000_000_000,
  });
  const first = firstSession.sync(readySource());
  assert.ok(first);
  await waitForPhase(first, 'ready', 'first catalog');
  assert.equal(await first.send({ operationId: OP, content: 'private prompt text' }), false);
  assert.equal(preparedBeforeJournal, true);
  assert.equal(firstHandle.dispatchCalls.length, 1);
  assert.equal(first.getState().pendingOperation?.operationId, OP);
  assert.equal(first.getState().errorCode, 'model_send_outcome_unknown');
  const stored = [...storage.values.values()][0]!;
  assert.doesNotMatch(stored, /private prompt text/);
  firstSession.dispose();
  await waitForPhase(first, 'disposed', 'first disposal');

  const restartedHandle = new FakeHandle();
  restartedHandle.resolveQueue.push({
    operationId: OP,
    state: 'accepted',
    resultRef: { kind: 'model_attempt', id: ATTEMPT },
    errorCode: null,
  });
  const restartedSession = new DirectAssistantSession({
    createReal: (source) => {
      restartedHandle.setSource();
      return restartedHandle;
    },
    createJournal: (journalScope) =>
      createOperationRecoveryJournal(journalScope, { storage }),
    now: () => 1_800_000_000_001,
  });
  const restarted = restartedSession.sync(readySource({ epoch: 'epoch-2' }));
  assert.ok(restarted);
  await waitForPhase(restarted, 'error', 'restored pending');
  assert.equal(restarted.getState().pendingOperation?.operationId, OP);
  assert.equal(await restarted.send({ operationId: OP, content: 'again' }), false);
  assert.equal(restartedHandle.dispatchCalls.length, 0);
  assert.equal(await restarted.resume(), true);
  assert.equal(restartedHandle.dispatchCalls.length, 0);
  assert.equal(restartedHandle.resolveCalls[0]?.operationId, OP);
  assert.equal(restartedHandle.recoverCalls.length, 1);
  assert.equal(restarted.getState().pendingOperation, null);
  assert.equal(restarted.getState().confirmedSendOperationId, OP);
  assert.deepEqual(
    await createOperationRecoveryJournal(scope, { storage }).load(),
    [],
  );
  restartedSession.dispose();
});

test('model journal isolation follows server-derived user and grant scope without replaying across re-pair', async () => {
  const storage = memoryStorage();
  const firstHandle = new FakeHandle();
  firstHandle.dispatchError = new Error('connection dropped after dispatch');
  const firstSession = new DirectAssistantSession({
    createReal: () => firstHandle,
    createJournal: (scope) => createOperationRecoveryJournal(scope, { storage }),
  });
  const first = firstSession.sync(readySource({ userScope: USER_A, grant: GRANT_A }));
  assert.ok(first);
  await waitForPhase(first, 'ready', 'user A catalog');
  assert.equal(await first.send({ operationId: OP, content: 'hello' }), false);
  assert.equal(first.getState().pendingOperation?.operationId, OP);

  const userBHandle = new FakeHandle();
  const userBSession = new DirectAssistantSession({
    createReal: () => userBHandle,
    createJournal: (scope) => createOperationRecoveryJournal(scope, { storage }),
  });
  const userB = userBSession.sync(readySource({ userScope: USER_B, grant: GRANT_A }));
  assert.ok(userB);
  assert.notEqual(userB, first);
  await waitForPhase(userB, 'ready', 'user B catalog');
  assert.equal(userB.getState().pendingOperation, null);
  assert.equal(await userB.send({ operationId: OP, content: 'hello' }), true);
  assert.equal(userBHandle.dispatchCalls.length, 1);
  userBSession.dispose();

  const grantBHandle = new FakeHandle();
  const grantBSession = new DirectAssistantSession({
    createReal: () => grantBHandle,
    createJournal: (scope) => createOperationRecoveryJournal(scope, { storage }),
  });
  const grantB = grantBSession.sync(readySource({ userScope: USER_A, grant: GRANT_B }));
  assert.ok(grantB);
  assert.notEqual(grantB, first);
  await waitForPhase(grantB, 'error', 'same-user grant change recovery');
  assert.equal(grantB.getState().pendingOperation?.operationId, OP);
  assert.equal(await grantB.send({ operationId: OP, content: 'again' }), false);
  assert.equal(grantBHandle.dispatchCalls.length, 0);
  grantBSession.dispose();
  firstSession.dispose();
});

test('model pending journal helper restores prompt chunk metadata without content', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const journal = createModelPendingRecoveryJournal(
    createOperationRecoveryJournal(scope, { storage }),
    { now: () => 1_800_000_000_000 },
  );
  await journal.begin({
    operationId: OP,
    phase: 'prompt',
    promptId: 'prompt:v1:66666666-6666-4666-8666-666666666666',
    promptChunks: [
      {
        operationId: '77777777-7777-4777-8777-777777777777',
        index: 0,
        totalChunks: 1,
        content: 'must not persist',
      },
    ],
    createOperationId: '88888888-8888-4888-8888-888888888888',
    chatId: null,
    attemptId: null,
  });
  const restored = await createModelPendingRecoveryJournal(
    createOperationRecoveryJournal(scope, { storage }),
  ).loadPending();
  assert.equal(restored?.phase, 'prompt');
  assert.equal(restored?.promptChunks[0]?.operationId, '77777777-7777-4777-8777-777777777777');
  assert.equal(restored?.promptChunks[0]?.content, '');
  assert.doesNotMatch([...storage.values.values()][0]!, /must not persist/);
});

test('unknown journal begin result halts the original model send before dispatch', async () => {
  const unknownEntry = {
    domain: 'model' as const,
    operationId: OP,
    method: 'models.chat.send',
    targetId: null,
    fingerprint: 'f'.repeat(64),
    state: 'outcome_unknown' as const,
    phase: 'send' as const,
    promptId: 'prompt:v1:66666666-6666-4666-8666-666666666666',
    promptOperationIds: [],
    createOperationId: null,
    chatId: null,
    attemptId: null,
    recordedAt: 1_800_000_000_000,
  };
  const journal = {
    async load() {
      return [];
    },
    async begin() {
      return unknownEntry;
    },
    async update() {
      return unknownEntry;
    },
    async markOutcomeUnknown() {
      return true;
    },
    async settle() {
      return true;
    },
  };
  const handle = new FakeHandle();
  const controller = new MobileModelController(handle, {
    pendingJournal: createModelPendingRecoveryJournal(journal),
  });
  await controller.start();
  assert.equal(
    await controller.send({ operationId: OP, content: 'must not dispatch' }),
    false,
  );
  assert.equal(handle.dispatchCalls.length, 0);
  assert.equal(controller.getState().errorCode, 'model_operation_outcome_unknown');
  await controller.dispose();
});

test('concurrent model sends are single-flight in one controller and atomically exclusive across controllers', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const singleHandle = new FakeHandle();
  const single = new MobileModelController(singleHandle, {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage }),
      { now: () => 1_800_000_000_000 },
    ),
  });
  await single.start();
  const [first, second] = await Promise.all([
    single.send({ operationId: OP, content: 'first' }),
    single.send({ operationId: OP_NEXT, content: 'second' }),
  ]);
  assert.equal([first, second].filter(Boolean).length, 1);
  assert.equal(singleHandle.dispatchCalls.length, 1);
  await single.dispose();

  const sharedStorage = memoryStorage();
  const gate = deferred<void>();
  const handleA = new FakeHandle();
  handleA.dispatchGate = gate.promise;
  const handleB = new FakeHandle();
  const controllerA = new MobileModelController(handleA, {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage: sharedStorage }),
    ),
  });
  const controllerB = new MobileModelController(handleB, {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage: sharedStorage }),
    ),
  });
  await Promise.all([controllerA.start(), controllerB.start()]);
  const sendA = controllerA.send({ operationId: OP, content: 'holding send' });
  while (handleA.dispatchCalls.length === 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(
    await controllerB.send({ operationId: OP_NEXT, content: 'must not dispatch' }),
    false,
  );
  assert.equal(handleB.dispatchCalls.length, 0);
  assert.equal(controllerB.getState().errorCode, 'model_operation_in_progress');
  gate.resolve();
  assert.equal(await sendA, true);
  assert.equal(handleA.dispatchCalls.length, 1);
  await controllerA.dispose();
  await controllerB.dispose();
});

test('deferred model dispatch rejects resume while pending and completes exactly once', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const gate = deferred<void>();
  const handle = new FakeHandle();
  handle.dispatchGate = gate.promise;
  const controller = new MobileModelController(handle, {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage }),
    ),
  });
  await controller.start();
  const sending = controller.send({ operationId: OP, content: 'deferred completion' });
  while (handle.dispatchCalls.length === 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(controller.getState().phase, 'submitting');
  assert.equal(await controller.resume(), false);
  assert.equal(handle.resolveCalls.length, 0);
  assert.equal(controller.getState().pendingOperation?.operationId, OP);
  gate.resolve();
  assert.equal(await sending, true);
  assert.equal(handle.dispatchCalls.length, 1);
  assert.equal(handle.resolveCalls.length, 0);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().pendingOperation, null);
  assert.equal(controller.getState().confirmedSendOperationId, OP);
  assert.deepEqual(
    await createOperationRecoveryJournal(scope, { storage }).load(),
    [],
  );
  await controller.dispose();
});

test('deferred rejected model dispatch rejects resume and settles only after rejection', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const gate = deferred<void>();
  const handle = new FakeHandle();
  handle.dispatchGate = gate.promise.then(() => {
    throw new ModelOperationRejectedError('provider_rejected');
  });
  const controller = new MobileModelController(handle, {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage }),
    ),
  });
  await controller.start();
  const sending = controller.send({ operationId: OP, content: 'deferred rejection' });
  while (handle.dispatchCalls.length === 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  assert.equal(await controller.resume(), false);
  assert.equal(handle.resolveCalls.length, 0);
  gate.resolve();
  assert.equal(await sending, false);
  assert.equal(handle.dispatchCalls.length, 1);
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().errorCode, 'model_send_rejected');
  assert.equal(controller.getState().pendingOperation, null);
  assert.equal(controller.getState().confirmedSendOperationId, null);
  assert.deepEqual(
    await createOperationRecoveryJournal(scope, { storage }).load(),
    [],
  );
  await controller.dispose();
});

test('stale dispatch cannot overwrite a journal record promoted to outcome_unknown', async () => {
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY, deviceId: DEVICE, userScope: USER_A };
  const gate = deferred<void>();
  const handle = new FakeHandle();
  handle.dispatchGate = gate.promise;
  const controller = new MobileModelController(handle, {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage }),
    ),
  });
  await controller.start();
  const sending = controller.send({ operationId: OP, content: 'unknown outcome' });
  while (handle.dispatchCalls.length === 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  const durable = createOperationRecoveryJournal(scope, { storage });
  assert.equal(await durable.markOutcomeUnknown(OP), true);
  assert.equal(await controller.resume(), false);
  gate.resolve();
  assert.equal(await sending, false);
  const state = controller.getState();
  assert.equal(state.phase, 'error');
  assert.equal(state.errorCode, 'model_operation_outcome_unknown');
  assert.equal(state.pendingOperation?.operationId, OP);
  assert.equal(state.confirmedSendOperationId, null);
  assert.equal((await durable.load())[0]?.state, 'outcome_unknown');
  await controller.dispose();
});

test('model operation status lookup is bounded and abortable instead of hanging recovery', async () => {
  const handle = new FakeHandle();
  handle.dispatchError = new Error('connection dropped after dispatch');
  const controller = new MobileModelController(handle);
  await controller.start();
  assert.equal(await controller.send({ operationId: OP, content: 'pending' }), false);
  handle.resolveOperation = (input) => {
    handle.resolveCalls.push(input);
    return new Promise(() => undefined);
  };
  const pending = controller.resume();
  while (handle.resolveCalls.length === 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
  const disposing = controller.dispose();
  assert.equal(
    await Promise.race([
      pending,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 500)),
    ]),
    false,
  );
  await disposing;
  assert.equal(controller.getState().phase, 'disposed');

  const never = new FakeHandle();
  never.resolveOperation = () => new Promise(() => undefined);
  const started = Date.now();
  const timedOut = await resolveModelOperationStatus(
    never,
    OP,
    new AbortController().signal,
    10,
  );
  assert.equal(timedOut.state, 'outcome_unknown');
  assert.equal(timedOut.errorCode, 'operation_status_timeout');
  assert.ok(Date.now() - started < 500);
});
