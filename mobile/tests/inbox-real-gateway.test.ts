import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { InboxController, MemoryInboxRecoveryStore } from '../src/features/inbox/inboxController';
import {
  createRealInboxGatewayClient,
  createUnavailableInboxGatewayClient,
} from '../src/features/inbox/realGatewayClient';
import { GatewaySourceError } from '../src/features/connect/gatewaySourceErrors';
import {
  inboxRecoveryStorageKey,
  loadSecureInboxRecoveryStore,
} from '../src/features/inbox/secureRecoveryStore';
import {
  validateInboxForm,
  validateInboxSnapshot,
} from '../src/features/inbox/inboxValidation';
import type {
  InboxAction,
  InboxConfirmationProvider,
  InboxFormValue,
  InboxGatewayClient,
  InboxReceipt,
  MobileInboxItem,
} from '../src/features/inbox/types';
import { ProtocolAdapterError } from '../src/transport/e2eeContracts';

const NOW = 1_800_000_000_000;
const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const OP_APPROVE = '10000000-0000-4000-8000-000000000001';
const OP_RESPOND = '10000000-0000-4000-8000-000000000002';
const OP_UNKNOWN = '10000000-0000-4000-8000-000000000003';
const OP_MALFORMED = '10000000-0000-4000-8000-000000000004';
const OP_OFFLINE = '10000000-0000-4000-8000-000000000005';

function approvalItem(overrides: Partial<MobileInboxItem> = {}): MobileInboxItem {
  return {
    id: 'attn:v1:111111111111111111111111',
    kind: 'approval',
    title: 'Command approval requested',
    summary: 'Review the synthetic request.',
    sessionId: 'sess:v1:11111111111111111111111111111111',
    workspaceLabel: 'Workspace',
    hostLabel: 'Studio PC',
    createdAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    severity: 'warning',
    allowedActions: ['approve', 'deny'],
    requiresConfirmation: true,
    revision: 7,
    status: 'open',
    form: [],
    ...overrides,
  };
}

function inputItem(overrides: Partial<MobileInboxItem> = {}): MobileInboxItem {
  return approvalItem({
    id: 'attn:v1:222222222222222222222222',
    kind: 'user-input',
    title: 'User input requested',
    summary: 'The Agent is waiting for your input.',
    allowedActions: ['respond'],
    requiresConfirmation: false,
    revision: 11,
    form: [
      {
        id: 'scope',
        label: 'Scope',
        type: 'select',
        required: true,
        options: [
          { id: 'workspace', label: 'Workspace' },
          { id: 'host', label: 'Host' },
        ],
      },
      {
        id: 'regions',
        label: 'Regions',
        type: 'multiselect',
        required: true,
        options: [
          { id: 'eu', label: 'Europe' },
          { id: 'us', label: 'United States' },
        ],
      },
      {
        id: 'note',
        label: 'Private note',
        type: 'textarea',
        required: true,
        maxLength: 120,
        secret: true,
      },
    ],
    ...overrides,
  });
}

const confirmation: InboxConfirmationProvider = {
  async confirm() {
    return { approved: true, evidence: 'synthetic-local-confirmation' };
  },
};

function operationReceipt(
  operationId: string,
  method: 'inbox.decide' | 'inbox.respond',
  itemId: string,
  state: 'accepted' | 'completed' | 'rejected' | 'outcome_unknown',
) {
  return {
    operationId,
    method,
    state,
    fingerprintMatched: true,
    safeToResendSameOperationId: false,
    ...(state === 'accepted' || state === 'completed'
      ? { resultRef: { kind: 'inbox-item', id: itemId } }
      : {
          error: {
            code: state === 'rejected' ? 'conflict' : 'operation_outcome_unknown',
            messageKey: 'mobile.error.test',
            safeToRetrySameOperation: state === 'rejected',
          },
        }),
    ...(state === 'outcome_unknown' ? {} : { settledAt: NOW }),
  };
}

function fakeRealSource(
  handler: (
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ) => Promise<unknown>,
) {
  const calls: Array<{
    method: string;
    params: Readonly<Record<string, unknown>>;
    operationId?: string;
  }> = [];
  return {
    calls,
    source: {
      mode: 'real-ready',
      request: async (
        method: string,
        params: Readonly<Record<string, unknown>>,
        options?: { readonly operationId?: string },
      ) => {
        calls.push({
          method,
          params,
          ...(options?.operationId ? { operationId: options.operationId } : {}),
        });
        return handler(method, params, options);
      },
    },
  };
}

test('real Gateway inbox client uses snapshot, decide, and respond methods with authoritative receipts', async () => {
  const items: MobileInboxItem[] = [approvalItem(), inputItem()];
  const { source, calls } = fakeRealSource(async (method, params, options) => {
    if (method === 'inbox.snapshot') {
      return { items, authoritative: true };
    }
    if (method === 'inbox.decide') {
      assert.equal(params.decision, 'approve');
      assert.equal(Object.hasOwn(params, 'confirmationEvidence'), false);
      return operationReceipt(options!.operationId!, 'inbox.decide', String(params.itemId), 'completed');
    }
    if (method === 'inbox.respond') {
      return operationReceipt(options!.operationId!, 'inbox.respond', String(params.itemId), 'completed');
    }
    throw new Error(`unexpected ${method}`);
  });
  const client = createRealInboxGatewayClient(source as never);
  const controller = new InboxController({
    client,
    confirmation,
    recovery: new MemoryInboxRecoveryStore(),
    now: () => NOW,
  });
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  const approval = controller.getState().items[0]!;
  const approved = await controller.submit({
    operationId: OP_APPROVE,
    itemId: approval.id,
    expectedRevision: approval.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(approved.ok, true);
  assert.equal(controller.getState().items[0]?.status, 'resolved');
  assert.deepEqual(calls.at(-1), {
    method: 'inbox.decide',
    params: {
      itemId: approval.id,
      expectedRevision: approval.revision,
      decision: 'approve',
    },
    operationId: OP_APPROVE,
  });

  const duplicate = await controller.submit({
    operationId: OP_APPROVE,
    itemId: approval.id,
    expectedRevision: approval.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(duplicate.ok, true);
  assert.equal(calls.filter((call) => call.method === 'inbox.decide').length, 1);

  const input = controller.getState().items[1]!;
  const responded = await controller.submit({
    operationId: OP_RESPOND,
    itemId: input.id,
    expectedRevision: input.revision,
    action: 'respond',
    values: {
      scope: 'host',
      regions: ['eu', 'us'],
      note: 'synthetic private answer',
    },
  });
  assert.equal(responded.ok, true);
  assert.deepEqual(calls.at(-1), {
    method: 'inbox.respond',
    params: {
      itemId: input.id,
      expectedRevision: input.revision,
      values: {
        scope: 'host',
        regions: ['eu', 'us'],
        note: 'synthetic private answer',
      },
    },
    operationId: OP_RESPOND,
  });
  await controller.dispose();
});

test('real Gateway receipts map rejected and malformed outcomes without replaying writes', async () => {
  let mode: 'rejected' | 'malformed' | 'unknown' = 'rejected';
  let item = approvalItem();
  let listedItems: MobileInboxItem[] = [item];
  const { source, calls } = fakeRealSource(async (method, params, options) => {
    if (method === 'inbox.snapshot') {
      return { items: listedItems, authoritative: true };
    }
    if (mode === 'malformed') return { state: 'completed' };
    if (mode === 'unknown') {
      return operationReceipt(options!.operationId!, 'inbox.decide', String(params.itemId), 'outcome_unknown');
    }
    listedItems = [];
    return operationReceipt(options!.operationId!, 'inbox.decide', String(params.itemId), 'rejected');
  });
  const client = createRealInboxGatewayClient(source as never);
  const recovery = new MemoryInboxRecoveryStore();
  const controller = new InboxController({
    client,
    confirmation,
    recovery,
    now: () => NOW,
  });
  await controller.load();
  const rejected = await controller.submit({
    operationId: OP_APPROVE,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, 'gateway_rejected');
  assert.equal(controller.getState().items.length, 0);

  mode = 'malformed';
  item = approvalItem();
  listedItems = [item];
  await controller.refresh();
  const malformed = await controller.submit({
    operationId: OP_MALFORMED,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(malformed.reason, 'outcome_unknown');
  assert.equal(controller.getState().items[0]?.status, 'outcome_unknown');

  const before = calls.length;
  await controller.dispose();
  const reconstructed = new InboxController({
    client,
    confirmation,
    recovery,
    now: () => NOW,
  });
  await reconstructed.load();
  const blocked = await reconstructed.submit({
    operationId: OP_OFFLINE,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'item_not_open');
  assert.equal(calls.length, before + 2);
  assert.equal(
    calls.slice(before).filter((call) => call.method === 'inbox.decide').length,
    0,
  );
  await reconstructed.dispose();
});

test('offline snapshots and not-ready sources keep real Inbox read-only without fixture fallback', async () => {
  const item = approvalItem();
  const { source, calls } = fakeRealSource(async (method) => {
    if (method === 'inbox.snapshot') return { items: [item], authoritative: false };
    throw new Error('write must not be called');
  });
  const controller = new InboxController({
    client: createRealInboxGatewayClient(source as never),
    confirmation,
    now: () => NOW,
  });
  await controller.load();
  assert.equal(controller.getState().phase, 'offline');
  assert.equal(controller.getState().errorCode, 'inbox_offline');
  const result = await controller.submit({
    operationId: OP_OFFLINE,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(result.reason, 'offline');
  assert.equal(calls.length, 1);
  await controller.dispose();

  const unavailable = createUnavailableInboxGatewayClient('offline');
  const offline = new InboxController({
    client: unavailable,
    confirmation,
    now: () => NOW,
  });
  await offline.load();
  assert.equal(offline.getState().phase, 'offline');
  assert.equal(offline.getState().errorCode, 'inbox_offline');
  assert.equal(offline.getState().items.length, 0);
  await offline.dispose();
});

test('Inbox validation accepts Gateway option objects, multiselect, and masked secret fields', () => {
  const snapshot = validateInboxSnapshot({
    items: [inputItem()],
    authoritative: true,
  });
  assert.ok(snapshot);
  assert.equal(snapshot.authoritative, true);
  assert.equal(snapshot.items[0]?.form[0]?.type, 'select');
  const fields = snapshot.items[0]!.form;
  assert.equal(
    validateInboxForm(fields, {
      scope: 'host',
      regions: ['eu', 'us'],
      note: 'synthetic',
    }),
    true,
  );
  assert.equal(
    validateInboxForm(fields, {
      scope: 'host',
      regions: ['eu', 'eu'],
      note: 'synthetic',
    }),
    false,
  );
  assert.equal(
    validateInboxForm(fields, {
      scope: 'missing',
      regions: ['eu'],
      note: 'synthetic',
    }),
    false,
  );
  assert.equal(
    validateInboxForm(fields, {
      scope: 'host',
      regions: [],
      note: 'synthetic',
    }),
    false,
  );
  assert.equal(
    validateInboxSnapshot({ items: [approvalItem()], authoritative: 'yes' }),
    null,
  );
  const booleanField = [
    {
      id: 'confirm',
      label: 'Confirm',
      type: 'boolean' as const,
      required: true,
    },
  ];
  assert.equal(validateInboxForm(booleanField, { confirm: false }), true);
  assert.equal(validateInboxForm(booleanField, {}), false);
});

test('Inbox screen consumes the real Gateway hook and renders secure/multiselect controls', () => {
  const screen = fs.readFileSync(path.join(mobileRoot, 'app', '(tabs)', 'inbox.tsx'), 'utf8');
  const hook = fs.readFileSync(
    path.join(mobileRoot, 'src', 'features', 'inbox', 'useGatewayInbox.ts'),
    'utf8',
  );
  const card = fs.readFileSync(
    path.join(mobileRoot, 'src', 'features', 'inbox', 'InboxItemCard.tsx'),
    'utf8',
  );
  assert.match(screen, /useGatewayInbox\(/);
  assert.match(screen, /useGatewaySource\(/);
  assert.doesNotMatch(screen, /useFixtureInbox/);
  assert.match(hook, /createRealInboxGatewayClient/);
  assert.match(hook, /createUnavailableInboxGatewayClient/);
  assert.match(hook, /real-not-ready/);
  assert.match(card, /secureTextEntry=\{field\.secret === true\}/);
  assert.match(card, /accessibilityRole="checkbox"/);
  assert.match(card, /item\.permissionOptions/);
  assert.match(card, /inbox\.sendSelection/);
});

test('InboxController never retries a client-reported unknown write with a new operation ID', async () => {
  const item = approvalItem({ requiresConfirmation: false });
  let listCalls = 0;
  const submissions: string[] = [];
  const client: InboxGatewayClient = {
    async list() {
      listCalls += 1;
      return { items: [item], authoritative: true };
    },
    async submit(input) {
      submissions.push(input.operationId);
      return {
        operationId: input.operationId,
        itemId: input.itemId,
        revision: input.expectedRevision,
        status: 'outcome_unknown',
      };
    },
  };
  const recovery = new MemoryInboxRecoveryStore();
  const controller = new InboxController({
    client,
    confirmation,
    recovery,
    now: () => NOW,
  });
  await controller.load();
  await controller.submit({
    operationId: OP_UNKNOWN,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  await controller.dispose();
  const restored = new InboxController({
    client,
    confirmation,
    recovery,
    now: () => NOW,
  });
  await restored.load();
  const second = await restored.submit({
    operationId: OP_RESPOND,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(second.reason, 'item_not_open');
  assert.deepEqual(submissions, [OP_UNKNOWN]);
  assert.equal(listCalls, 2);
  await restored.dispose();
});

test('Inbox recovery guards persist in secure storage and fail closed when storage is unreadable', async () => {
  const values = new Map<string, string>();
  const secureStore = {
    async getItem(key: string) {
      return values.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      values.set(key, value);
    },
    async deleteItem(key: string) {
      values.delete(key);
    },
  };
  const partition = 'real:gw-inbox-test:dev-test';
  const item = approvalItem({ requiresConfirmation: false });
  const unknownClient: InboxGatewayClient = {
    async list() {
      return { items: [item], authoritative: true };
    },
    async submit(input) {
      return {
        operationId: input.operationId,
        itemId: input.itemId,
        revision: input.expectedRevision,
        status: 'outcome_unknown',
      };
    },
  };
  const recovery = await loadSecureInboxRecoveryStore(partition, secureStore);
  const controller = new InboxController({
    client: unknownClient,
    confirmation,
    recovery,
    now: () => NOW,
  });
  await controller.load();
  await controller.submit({
    operationId: OP_UNKNOWN,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  await controller.dispose();
  assert.ok(values.has(inboxRecoveryStorageKey(partition)));

  const restoredRecovery = await loadSecureInboxRecoveryStore(partition, secureStore);
  let submissions = 0;
  const restored = new InboxController({
    client: {
      list: async () => ({ items: [item], authoritative: true }),
      submit: async (input) => {
        submissions += 1;
        return {
          operationId: input.operationId,
          itemId: input.itemId,
          revision: input.expectedRevision,
          status: 'resolved' as const,
        };
      },
    },
    confirmation,
    recovery: restoredRecovery,
    now: () => NOW,
  });
  await restored.load();
  assert.equal(restored.getState().items[0]?.status, 'outcome_unknown');
  await restored.submit({
    operationId: OP_RESPOND,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(submissions, 0);
  await restored.dispose();

  values.set(inboxRecoveryStorageKey(partition), '{not-json');
  const corrupt = await loadSecureInboxRecoveryStore(partition, secureStore);
  const corruptController = new InboxController({
    client: unknownClient,
    confirmation,
    recovery: corrupt,
    now: () => NOW,
  });
  assert.equal(corruptController.getState().errorCode, 'inbox_recovery_unavailable');
  await corruptController.dispose();
});

test('expired operation history remains unknown and locked instead of becoming a rejected no-op', async () => {
  const item = approvalItem({ requiresConfirmation: false });
  const { source, calls } = fakeRealSource(async (method) => {
    if (method === 'inbox.snapshot') return { items: [item], authoritative: true };
    throw new ProtocolAdapterError('protocol_failed', {
      protocolCode: 'operation_history_expired',
      safeToRetrySameOperation: false,
    });
  });
  const controller = new InboxController({
    client: createRealInboxGatewayClient(source as never),
    confirmation,
    recovery: new MemoryInboxRecoveryStore(),
    now: () => NOW,
  });
  await controller.load();
  const result = await controller.submit({
    operationId: OP_UNKNOWN,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(result.reason, 'outcome_unknown');
  assert.equal(controller.getState().items[0]?.status, 'outcome_unknown');
  await controller.refresh();
  assert.equal(controller.getState().items[0]?.status, 'outcome_unknown');
  const blocked = await controller.submit({
    operationId: OP_RESPOND,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(blocked.ok, false);
  assert.equal(calls.filter((call) => call.method === 'inbox.decide').length, 1);
  await controller.dispose();
});

test('authorization revocation during inbox.decide and inbox.respond remains outcome_unknown across refresh and reconstruction', async () => {
  const scenarios: ReadonlyArray<{
    readonly method: 'inbox.decide' | 'inbox.respond';
    readonly item: MobileInboxItem;
    readonly action: InboxAction;
    readonly values: Readonly<Record<string, InboxFormValue>>;
    readonly error: () => unknown;
  }> = [
    {
      method: 'inbox.decide',
      item: approvalItem({ requiresConfirmation: false }),
      action: 'approve',
      values: {},
      error: () =>
        new ProtocolAdapterError('authorization_revoked', {
          protocolCode: 'authorization_revoked',
          safeToRetrySameOperation: false,
        }),
    },
    {
      method: 'inbox.respond',
      item: inputItem(),
      action: 'respond',
      values: {
        scope: 'host',
        regions: ['eu', 'us'],
        note: 'synthetic private answer',
      },
      error: () =>
        new GatewaySourceError({
          code: 'revoked',
          safeToRetrySameOperation: false,
        }),
    },
  ];

  for (const [index, scenario] of scenarios.entries()) {
    let writeStarted!: () => void;
    let rejectWrite!: (reason?: unknown) => void;
    const started = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const { source, calls } = fakeRealSource((method) => {
      if (method === 'inbox.snapshot') {
        return Promise.resolve({ items: [scenario.item], authoritative: true });
      }
      if (method === scenario.method) {
        writeStarted();
        return new Promise<unknown>((_resolve, reject) => {
          rejectWrite = reject;
        });
      }
      throw new Error(`unexpected ${method}`);
    });
    const rawClient = createRealInboxGatewayClient(source as never);
    const receipts: InboxReceipt[] = [];
    const client: InboxGatewayClient = {
      list: (input) => rawClient.list(input),
      async submit(input) {
        const receipt = await rawClient.submit(input);
        receipts.push(receipt);
        return receipt;
      },
    };
    const firstOperationId = `40000000-0000-4000-8000-00000000000${index + 1}`;
    const secondOperationId = `50000000-0000-4000-8000-00000000000${index + 1}`;
    const recovery = new MemoryInboxRecoveryStore();
    const controller = new InboxController({
      client,
      confirmation,
      recovery,
      now: () => NOW,
    });
    await controller.load();
    const submission = controller.submit({
      operationId: firstOperationId,
      itemId: scenario.item.id,
      expectedRevision: scenario.item.revision,
      action: scenario.action,
      values: scenario.values,
    });
    await started;
    assert.equal(controller.getState().actingItemId, scenario.item.id);
    rejectWrite(scenario.error());
    const result = await submission;

    assert.equal(result.reason, 'outcome_unknown');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.operationId, firstOperationId);
    assert.equal(receipts[0]?.status, 'outcome_unknown');
    assert.equal(controller.getState().items[0]?.status, 'outcome_unknown');
    assert.equal(calls.filter((call) => call.method === scenario.method).length, 1);

    await controller.refresh();
    assert.equal(controller.getState().items[0]?.status, 'outcome_unknown');
    await controller.dispose();

    const restored = new InboxController({
      client,
      confirmation,
      recovery,
      now: () => NOW,
    });
    await restored.load();
    assert.equal(restored.getState().items[0]?.status, 'outcome_unknown');
    const blocked = await restored.submit({
      operationId: secondOperationId,
      itemId: scenario.item.id,
      expectedRevision: scenario.item.revision,
      action: scenario.action,
      values: scenario.values,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'item_not_open');
    assert.equal(receipts.length, 1);
    assert.equal(calls.filter((call) => call.method === scenario.method).length, 1);
    await restored.dispose();
  }
});

test('ACP permission options are explicitly selected and carry their scope', async () => {
  const item = approvalItem({
    kind: 'approval',
    title: 'ACP permission requested',
    allowedActions: ['select'],
    permissionOptions: [
      { id: 'allow-once', name: 'Allow once', kind: 'allow_once', scope: 'once' },
      {
        id: 'allow-always',
        name: 'Always allow',
        kind: 'allow_always',
        scope: 'persistent',
      },
    ],
  });
  const { source, calls } = fakeRealSource(async (method, params, options) => {
    if (method === 'inbox.snapshot') return { items: [item], authoritative: true };
    if (method === 'inbox.decide') {
      return operationReceipt(
        options!.operationId!,
        'inbox.decide',
        String(params.itemId),
        'completed',
      );
    }
    throw new Error(`unexpected ${method}`);
  });
  const controller = new InboxController({
    client: createRealInboxGatewayClient(source as never),
    confirmation,
    now: () => NOW,
  });
  await controller.load();
  const generic = await controller.submit({
    operationId: OP_APPROVE,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'approve',
    values: {},
  });
  assert.equal(generic.reason, 'action_not_allowed');
  const selected = await controller.submit({
    operationId: OP_RESPOND,
    itemId: item.id,
    expectedRevision: item.revision,
    action: 'select',
    values: {},
    optionId: 'allow-always',
  });
  assert.equal(selected.ok, true);
  assert.deepEqual(calls.at(-1), {
    method: 'inbox.decide',
    params: {
      itemId: item.id,
      expectedRevision: item.revision,
      decision: 'select',
      optionId: 'allow-always',
    },
    operationId: OP_RESPOND,
  });
  assert.equal(controller.getState().items[0]?.status, 'resolved');
  await controller.dispose();
});

test('recovery guards are bounded without dropping unresolved unknowns or bricking above 500', async () => {
  const terminalGuards = Array.from({ length: 501 }, (_, index) => ({
    itemId: `attn:v1:${index.toString(16).padStart(24, '0')}`,
    operationId: `30000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`,
    revision: 1,
    status: 'resolved' as const,
  }));
  const unresolved = {
    itemId: 'attn:v1:ffffffffffffffffffffffff',
    operationId: OP_UNKNOWN,
    revision: 1,
    status: 'outcome_unknown' as const,
  };
  const recovery = new MemoryInboxRecoveryStore();
  recovery.write([...terminalGuards, unresolved]);
  let authoritative = false;
  const controller = new InboxController({
    client: {
      list: async () => ({ items: [], authoritative }),
      submit: async () => {
        throw new Error('must not submit');
      },
    },
    confirmation,
    recovery,
    now: () => NOW,
  });
  await controller.load();
  assert.equal(controller.getState().errorCode, 'inbox_offline');
  assert.equal(recovery.read().length, 501);
  assert.equal(
    recovery.read().some(
      (guard) => guard.itemId === unresolved.itemId && guard.status === 'outcome_unknown',
    ),
    true,
  );
  assert.equal(
    recovery.read().filter((guard) => guard.status !== 'outcome_unknown').length,
    500,
  );
  authoritative = true;
  await controller.refresh();
  assert.deepEqual(recovery.read(), [unresolved]);
  await controller.dispose();
});
