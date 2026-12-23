import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInboxOperationId,
  InboxController,
  MemoryInboxRecoveryStore,
} from '../src/features/inbox/inboxController';
import type {
  InboxConfirmationProvider,
  InboxGatewayClient,
  InboxReceipt,
  InboxSubmission,
  MobileInboxItem,
} from '../src/features/inbox/types';

const NOW = 1_800_000_000_000;
const OP = {
  operation1: '00000000-0000-4000-8000-000000000001',
  duplicate: '00000000-0000-4000-8000-000000000002',
  inputInvalid1: '00000000-0000-4000-8000-000000000003',
  inputInvalid2: '00000000-0000-4000-8000-000000000004',
  inputInvalid3: '00000000-0000-4000-8000-000000000005',
  wrongAction: '00000000-0000-4000-8000-000000000006',
  staleRevision: '00000000-0000-4000-8000-000000000007',
  confirmDenied: '00000000-0000-4000-8000-000000000008',
  offline: '00000000-0000-4000-8000-000000000009',
  rejected: '00000000-0000-4000-8000-000000000010',
  expired: '00000000-0000-4000-8000-000000000011',
  unknown: '00000000-0000-4000-8000-000000000012',
  concurrent: '00000000-0000-4000-8000-000000000013',
  rejectedDuplicate: '00000000-0000-4000-8000-000000000014',
  expiredDuplicate: '00000000-0000-4000-8000-000000000015',
  sensitive: '00000000-0000-4000-8000-000000000016',
  controlChar: '00000000-0000-4000-8000-000000000017',
} as const;

function approvalItem(overrides: Partial<MobileInboxItem> = {}): MobileInboxItem {
  return {
    id: 'approval-1',
    kind: 'approval',
    title: 'Run workspace tests',
    summary: 'Codex wants to run the test command on Studio PC.',
    sessionId: 'session-1',
    workspaceLabel: 'Studio PC · Main',
    hostLabel: 'Studio PC',
    createdAt: NOW - 100,
    expiresAt: NOW + 60_000,
    severity: 'warning',
    allowedActions: ['approve', 'deny'],
    requiresConfirmation: true,
    revision: 3,
    status: 'open',
    form: [],
    ...overrides,
  };
}

function inputItem(): MobileInboxItem {
  return approvalItem({
    id: 'input-1',
    kind: 'user-input',
    allowedActions: ['respond'],
    requiresConfirmation: false,
    form: [
      {
        id: 'environment',
        label: 'Environment',
        type: 'select',
        required: true,
        options: ['staging', 'production'],
      },
      {
        id: 'note',
        label: 'Note',
        type: 'textarea',
        required: true,
        maxLength: 200,
      },
      {
        id: 'confirm',
        label: 'I understand',
        type: 'boolean',
        required: true,
      },
    ],
  });
}

class FakeInboxClient implements InboxGatewayClient {
  items: MobileInboxItem[] = [approvalItem()];
  readonly submissions: InboxSubmission[] = [];
  receipts: Array<InboxReceipt | Error> = [];
  listError: Error | null = null;

  async list(): Promise<readonly MobileInboxItem[]> {
    if (this.listError) throw this.listError;
    return this.items;
  }

  async submit(input: InboxSubmission): Promise<InboxReceipt> {
    this.submissions.push(input);
    const next = this.receipts.shift();
    if (!next) throw new Error('missing receipt');
    if (next instanceof Error) throw next;
    return next;
  }
}

class FakeConfirmation implements InboxConfirmationProvider {
  calls: Array<Parameters<InboxConfirmationProvider['confirm']>[0]> = [];
  beforeResolve: (() => void) | null = null;
  decision: { approved: boolean; evidence: string | null } = {
    approved: true,
    evidence: 'biometric-proof-1',
  };

  async confirm(input: Parameters<InboxConfirmationProvider['confirm']>[0]) {
    this.calls.push(input);
    this.beforeResolve?.();
    return this.decision;
  }
}

test('InboxController loads authoritative items and marks expired approvals read-only', async () => {
  const client = new FakeInboxClient();
  client.items = [
    approvalItem(),
    approvalItem({
      id: 'approval-expired',
      expiresAt: NOW - 1,
      createdAt: NOW - 1_000,
    }),
  ];
  const controller = new InboxController({ client, now: () => NOW });
  await controller.load();
  assert.equal(controller.getState().phase, 'ready');
  assert.equal(controller.getState().items[0]?.status, 'open');
  assert.equal(controller.getState().items[1]?.status, 'expired');
  await controller.dispose();
});

test('high-risk approval requires native confirmation evidence and follows the Gateway receipt', async () => {
  const client = new FakeInboxClient();
  client.receipts.push({
    operationId: OP.operation1,
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({
    client,
    confirmation,
    now: () => NOW,
  });
  await controller.load();
  const result = await controller.submit({
    operationId: OP.operation1,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  assert.equal(result.ok, true);
  assert.equal(confirmation.calls.length, 1);
  assert.deepEqual(confirmation.calls[0], {
    itemId: 'approval-1',
    itemTitle: 'Run workspace tests',
    action: 'approve',
    operationId: OP.operation1,
    risk: 'high',
  });
  assert.deepEqual(client.submissions[0]?.confirmationEvidence, 'biometric-proof-1');
  assert.equal(controller.getState().items[0]?.status, 'resolved');
  assert.equal(controller.getState().items[0]?.revision, 4);
  assert.equal(controller.getState().actingItemId, null);
  await controller.dispose();
});

test('duplicate approvals are idempotent by operation ID and conflicting reuse is blocked', async () => {
  const client = new FakeInboxClient();
  client.receipts.push({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const first = await controller.submit({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  const second = await controller.submit({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  const conflict = await controller.submit({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    expectedRevision: 4,
    action: 'deny',
    values: {},
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(conflict.reason, 'operation_conflict');
  assert.equal(confirmation.calls.length, 1);
  assert.equal(client.submissions.length, 1);
  await controller.dispose();
});

test('InboxController validates form values, allowed actions, stale revisions and confirmation denial', async () => {
  const client = new FakeInboxClient();
  client.items = [inputItem(), approvalItem()];
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();

  assert.equal(
    (
      await controller.submit({
        operationId: OP.inputInvalid1,
        itemId: 'input-1',
        expectedRevision: 3,
        action: 'respond',
        values: {
          environment: 'staging',
          note: 'ready',
        },
      })
    ).reason,
    'form_invalid',
  );
  assert.equal(
    (
      await controller.submit({
        operationId: OP.inputInvalid2,
        itemId: 'input-1',
        expectedRevision: 3,
        action: 'respond',
        values: {
          environment: 'invalid',
          note: 'ready',
          confirm: true,
        },
      })
    ).reason,
    'form_invalid',
  );
  assert.equal(
    (
      await controller.submit({
        operationId: OP.inputInvalid3,
        itemId: 'input-1',
        expectedRevision: 3,
        action: 'respond',
        values: {
          environment: 'staging',
          note: 'ready',
          confirm: true,
          extra: 'blocked',
        },
      })
    ).reason,
    'form_invalid',
  );
  assert.equal(
    (
      await controller.submit({
        operationId: OP.controlChar,
        itemId: 'input-1',
        expectedRevision: 3,
        action: 'respond',
        values: {
          environment: 'staging',
          note: 'ready\u0000value',
          confirm: true,
        },
      })
    ).reason,
    'form_invalid',
  );
  assert.equal(
    (
      await controller.submit({
        operationId: OP.wrongAction,
        itemId: 'input-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'action_not_allowed',
  );
  assert.equal(
    (
      await controller.submit({
        operationId: OP.staleRevision,
        itemId: 'approval-1',
        expectedRevision: 2,
        action: 'approve',
        values: {},
      })
    ).reason,
    'item_not_open',
  );

  confirmation.decision = { approved: false, evidence: null };
  assert.equal(
    (
      await controller.submit({
        operationId: OP.confirmDenied,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'deny',
        values: {},
      })
    ).reason,
    'confirmation_denied',
  );
  assert.equal(client.submissions.length, 0);
  assert.equal(controller.getState().items.find((item) => item.id === 'approval-1')?.status, 'open');
  await controller.dispose();
});

test('offline or unconfirmed Inbox writes stop before Gateway and never enter a retry queue', async () => {
  const client = new FakeInboxClient();
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  controller.markOffline();
  assert.equal(
    (
      await controller.submit({
        operationId: OP.offline,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'offline',
  );
  assert.equal(confirmation.calls.length, 0);
  assert.equal(client.submissions.length, 0);
  assert.equal(controller.getState().items[0]?.status, 'open');
  await controller.dispose();
});

test('Gateway rejection, expiry and unknown outcomes are authoritative and unknown is never replayed', async () => {
  const client = new FakeInboxClient();
  client.items = [approvalItem(), inputItem()];
  client.receipts.push(
    {
      operationId: OP.rejected,
      itemId: 'approval-1',
      revision: 4,
      status: 'rejected',
    },
    {
      operationId: OP.expired,
      itemId: 'input-1',
      revision: 4,
      status: 'expired',
    },
  );
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const rejected = await controller.submit({
    operationId: OP.rejected,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'deny',
    values: {},
  });
  assert.equal(rejected.reason, 'gateway_rejected');
  assert.equal(controller.getState().items.find((item) => item.id === 'approval-1')?.status, 'open');
  const expired = await controller.submit({
    operationId: OP.expired,
    itemId: 'input-1',
    expectedRevision: 3,
    action: 'respond',
    values: {
      environment: 'staging',
      note: 'ready',
      confirm: true,
    },
  });
  assert.equal(expired.reason, 'expired');
  assert.equal(controller.getState().items.find((item) => item.id === 'input-1')?.status, 'expired');
  await controller.dispose();

  const unknownClient = new FakeInboxClient();
  unknownClient.receipts.push(new Error('connection lost after dispatch'));
  const unknownConfirmation = new FakeConfirmation();
  const unknown = new InboxController({
    client: unknownClient,
    confirmation: unknownConfirmation,
    now: () => NOW,
  });
  await unknown.load();
  const first = await unknown.submit({
    operationId: OP.unknown,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  assert.equal(first.reason, 'outcome_unknown');
  assert.equal(unknown.getState().items[0]?.status, 'outcome_unknown');
  assert.equal(unknown.getState().errorCode, 'outcome_unknown');
  const duplicate = await unknown.submit({
    operationId: OP.unknown,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  assert.equal(duplicate.reason, 'outcome_unknown');
  assert.equal(unknownClient.submissions.length, 1);
  assert.equal(unknownConfirmation.calls.length, 1);
  await unknown.dispose();
});

test('a pending high-risk confirmation reserves the intent before another submission can dispatch', async () => {
  const client = new FakeInboxClient();
  client.receipts.push({
    operationId: OP.concurrent,
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  let resolveConfirmation!: (value: { approved: boolean; evidence: string | null }) => void;
  let confirmationCalls = 0;
  const confirmation: InboxConfirmationProvider = {
    confirm() {
      confirmationCalls += 1;
      return new Promise((resolve) => {
        resolveConfirmation = resolve;
      });
    },
  };
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const input = {
    operationId: OP.concurrent,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve' as const,
    values: {},
  };
  const first = controller.submit(input);
  const duplicate = await controller.submit(input);
  assert.equal(duplicate.reason, 'item_not_open');
  assert.equal(confirmationCalls, 1);
  assert.equal(client.submissions.length, 0);
  resolveConfirmation({ approved: true, evidence: 'biometric-proof-concurrent' });
  assert.equal((await first).ok, true);
  assert.equal(client.submissions.length, 1);
  assert.equal(confirmationCalls, 1);
  await controller.dispose();
});

test('duplicate deterministic rejections and expiries return the recorded outcome without redispatch', async () => {
  const client = new FakeInboxClient();
  client.items = [approvalItem(), inputItem()];
  client.receipts.push(
    {
      operationId: OP.rejectedDuplicate,
      itemId: 'approval-1',
      revision: 4,
      status: 'rejected',
    },
    {
      operationId: OP.expiredDuplicate,
      itemId: 'input-1',
      revision: 4,
      status: 'expired',
    },
  );
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const rejectedInput = {
    operationId: OP.rejectedDuplicate,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'deny' as const,
    values: {},
  };
  assert.equal((await controller.submit(rejectedInput)).reason, 'gateway_rejected');
  assert.equal((await controller.submit(rejectedInput)).reason, 'gateway_rejected');
  const expiredInput = {
    operationId: OP.expiredDuplicate,
    itemId: 'input-1',
    expectedRevision: 3,
    action: 'respond' as const,
    values: { environment: 'staging', note: 'ready', confirm: true },
  };
  assert.equal((await controller.submit(expiredInput)).reason, 'expired');
  assert.equal((await controller.submit(expiredInput)).reason, 'expired');
  assert.equal(client.submissions.length, 2);
  assert.equal(confirmation.calls.length, 1);
  await controller.dispose();
});

test('action results expose stable codes without echoing sensitive inbox details', async () => {
  const client = new FakeInboxClient();
  client.items = [
    approvalItem({
      summary: 'sensitive-marker: token=not-for-logs',
    }),
  ];
  const controller = new InboxController({
    client,
    confirmation: new FakeConfirmation(),
    now: () => NOW,
  });
  await controller.load();
  const result = await controller.submit({
    operationId: OP.sensitive,
    itemId: 'approval-1',
    expectedRevision: 1,
    action: 'approve',
    values: {},
  });
  assert.deepEqual(Object.keys(result).sort(), ['itemId', 'ok', 'reason']);
  assert.equal(result.reason, 'item_not_open');
  assert.equal(JSON.stringify(result).includes('sensitive-marker'), false);
  assert.equal(JSON.stringify(result).includes('not-for-logs'), false);
  await controller.dispose();
});

test('refresh cannot unlock an in-flight Gateway write or cause duplicate dispatch', async () => {
  let submissions = 0;
  let markDispatched!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    markDispatched = resolve;
  });
  let releaseReceipt!: (receipt: InboxReceipt) => void;
  const client: InboxGatewayClient = {
    async list() {
      return [approvalItem({ requiresConfirmation: false })];
    },
    async submit() {
      submissions += 1;
      markDispatched();
      return new Promise<InboxReceipt>((resolve) => {
        releaseReceipt = resolve;
      });
    },
  };
  const controller = new InboxController({ client, now: () => NOW });
  await controller.load();
  const input = {
    operationId: OP.concurrent,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve' as const,
    values: {},
  };
  const first = controller.submit(input);
  await dispatched;
  await controller.refresh();
  assert.equal(controller.getState().actingItemId, 'approval-1');
  assert.equal(controller.getState().items[0]?.status, 'acting');
  const duplicate = await controller.submit(input);
  assert.equal(duplicate.reason, 'item_not_open');
  assert.equal(submissions, 1);
  releaseReceipt({
    operationId: OP.concurrent,
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  assert.equal((await first).ok, true);
  assert.equal(submissions, 1);
  await controller.dispose();
});

test('outcome unknown remains locked across refresh and controller recreation', async () => {
  const recovery = new MemoryInboxRecoveryStore();
  const firstClient = new FakeInboxClient();
  firstClient.items = [approvalItem({ requiresConfirmation: false })];
  firstClient.receipts.push(new Error('connection lost after dispatch'));
  const first = new InboxController({
    client: firstClient,
    recovery,
    now: () => NOW,
  });
  await first.load();
  assert.equal(
    (
      await first.submit({
        operationId: OP.unknown,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'outcome_unknown',
  );
  await first.refresh();
  assert.equal(first.getState().items[0]?.status, 'outcome_unknown');
  await first.dispose();

  const restartedClient = new FakeInboxClient();
  restartedClient.items = [approvalItem({ requiresConfirmation: false })];
  const restarted = new InboxController({
    client: restartedClient,
    recovery,
    now: () => NOW,
  });
  await restarted.load();
  assert.equal(restarted.getState().items[0]?.status, 'outcome_unknown');
  assert.equal(
    (
      await restarted.submit({
        operationId: OP.concurrent,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'item_not_open',
  );
  assert.equal(restartedClient.submissions.length, 0);
  await restarted.dispose();
});

test('confirmation re-reads expiry, revision and permissions before dispatch', async () => {
  let nowValue = NOW;
  const expiringClient = new FakeInboxClient();
  const expiringConfirmation = new FakeConfirmation();
  expiringConfirmation.beforeResolve = () => {
    nowValue = NOW + 60_001;
  };
  const expiring = new InboxController({
    client: expiringClient,
    confirmation: expiringConfirmation,
    now: () => nowValue,
  });
  await expiring.load();
  assert.equal(
    (
      await expiring.submit({
        operationId: OP.operation1,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'expired',
  );
  assert.equal(expiringClient.submissions.length, 0);
  await expiring.dispose();

  const revisedClient = new FakeInboxClient();
  const revisedConfirmation = new FakeConfirmation();
  revisedConfirmation.beforeResolve = () => {
    revisedClient.items = [
      approvalItem({
        revision: 4,
        allowedActions: ['deny'],
        requiresConfirmation: false,
      }),
    ];
  };
  const revised = new InboxController({
    client: revisedClient,
    confirmation: revisedConfirmation,
    now: () => NOW,
  });
  await revised.load();
  assert.equal(
    (
      await revised.submit({
        operationId: OP.duplicate,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'item_not_open',
  );
  assert.equal(revisedClient.submissions.length, 0);
  await revised.dispose();
});

test('Gateway rejection reloads authoritative actions instead of retaining stale permissions', async () => {
  class RejectingClient extends FakeInboxClient {
    override async submit(input: InboxSubmission): Promise<InboxReceipt> {
      const receipt = await super.submit(input);
      this.items = this.items.map((item) =>
        item.id === input.itemId
          ? {
              ...item,
              revision: 4,
              allowedActions: ['deny'],
              requiresConfirmation: false,
            }
          : item,
      );
      return receipt;
    }
  }
  const client = new RejectingClient();
  client.items = [approvalItem({ requiresConfirmation: false })];
  client.receipts.push({
    operationId: OP.rejected,
    itemId: 'approval-1',
    revision: 4,
    status: 'rejected',
  });
  const controller = new InboxController({
    client,
    confirmation: new FakeConfirmation(),
    now: () => NOW,
  });
  await controller.load();
  assert.equal(
    (
      await controller.submit({
        operationId: OP.rejected,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'deny',
        values: {},
      })
    ).reason,
    'gateway_rejected',
  );
  const projected = controller.getState().items[0];
  assert.equal(projected?.revision, 4);
  assert.deepEqual(projected?.allowedActions, ['deny']);
  assert.equal(
    (
      await controller.submit({
        operationId: OP.concurrent,
        itemId: 'approval-1',
        expectedRevision: 4,
        action: 'approve',
        values: {},
      })
    ).reason,
    'action_not_allowed',
  );
  assert.equal(client.submissions.length, 1);
  await controller.dispose();
});

test('malformed snapshots keep cached items locked and non-UUID operations fail closed', async () => {
  const client = new FakeInboxClient();
  client.items = [approvalItem({ requiresConfirmation: false })];
  const controller = new InboxController({ client, now: () => NOW });
  await controller.load();
  assert.equal(
    (
      await controller.submit({
        operationId: 'not-a-uuid',
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'operation_conflict',
  );
  assert.equal(client.submissions.length, 0);
  client.items = [{ id: 'broken' }] as unknown as MobileInboxItem[];
  await controller.refresh();
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'inbox_invalid');
  assert.equal(controller.getState().items.length, 1);
  assert.equal(
    (
      await controller.submit({
        operationId: createInboxOperationId(),
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'offline',
  );
  assert.match(
    createInboxOperationId(),
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  await controller.dispose();
});

test('failed recovery persistence blocks dispatch and invalid revision receipts stay unknown', async () => {
  const blockedClient = new FakeInboxClient();
  blockedClient.items = [approvalItem({ requiresConfirmation: false })];
  const blocked = new InboxController({
    client: blockedClient,
    recovery: {
      read: () => [],
      write: () => {
        throw new Error('disk unavailable');
      },
    },
    now: () => NOW,
  });
  await blocked.load();
  assert.equal(
    (
      await blocked.submit({
        operationId: OP.operation1,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'recovery_unavailable',
  );
  assert.equal(blockedClient.submissions.length, 0);
  assert.equal(blocked.getState().items[0]?.status, 'open');
  await blocked.dispose();

  const invalidClient = new FakeInboxClient();
  invalidClient.items = [approvalItem({ requiresConfirmation: false })];
  invalidClient.receipts.push({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    revision: 2,
    status: 'resolved',
  });
  const invalid = new InboxController({
    client: invalidClient,
    now: () => NOW,
  });
  await invalid.load();
  assert.equal(
    (
      await invalid.submit({
        operationId: OP.duplicate,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'outcome_unknown',
  );
  assert.equal(invalid.getState().items[0]?.status, 'outcome_unknown');
  assert.equal(
    (
      await invalid.submit({
        operationId: OP.duplicate,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'outcome_unknown',
  );
  assert.equal(invalidClient.submissions.length, 1);
  await invalid.dispose();
});

test('a refresh started before submission cannot apply the new unknown guard to the acting item', async () => {
  let listCalls = 0;
  let markOldRefreshStarted!: () => void;
  const oldRefreshStarted = new Promise<void>((resolve) => {
    markOldRefreshStarted = resolve;
  });
  let releaseOldRefresh!: (items: MobileInboxItem[]) => void;
  let releaseReceipt!: (receipt: InboxReceipt) => void;
  let markSubmitStarted!: () => void;
  const submitStarted = new Promise<void>((resolve) => {
    markSubmitStarted = resolve;
  });
  const client: InboxGatewayClient = {
    async list() {
      listCalls += 1;
      if (listCalls === 1) return [approvalItem({ requiresConfirmation: false })];
      markOldRefreshStarted();
      return new Promise<readonly MobileInboxItem[]>((resolve) => {
        releaseOldRefresh = (items) => resolve(items);
      });
    },
    submit() {
      markSubmitStarted();
      return new Promise<InboxReceipt>((resolve) => {
        releaseReceipt = resolve;
      });
    },
  };
  const controller = new InboxController({ client, now: () => NOW });
  await controller.load();
  const oldRefresh = controller.refresh();
  await oldRefreshStarted;
  const submission = controller.submit({
    operationId: OP.concurrent,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  releaseOldRefresh([approvalItem({ requiresConfirmation: false })]);
  await oldRefresh;
  await submitStarted;
  assert.equal(controller.getState().items[0]?.status, 'acting');
  assert.equal(controller.getState().actingItemId, 'approval-1');
  releaseReceipt({
    operationId: OP.concurrent,
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  assert.equal((await submission).ok, true);
  assert.equal(controller.getState().items[0]?.status, 'resolved');
  await controller.dispose();
});

test('confirmation snapshot corruption is distinct from offline and never dispatches', async () => {
  const client = new FakeInboxClient();
  const confirmation = new FakeConfirmation();
  confirmation.beforeResolve = () => {
    client.items = [{ id: 'corrupt' }] as unknown as MobileInboxItem[];
  };
  const controller = new InboxController({
    client,
    confirmation,
    now: () => NOW,
  });
  await controller.load();
  assert.equal(
    (
      await controller.submit({
        operationId: OP.operation1,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'snapshot_invalid',
  );
  assert.equal(controller.getState().phase, 'error');
  assert.equal(controller.getState().errorCode, 'inbox_invalid');
  assert.equal(client.submissions.length, 0);
  await controller.dispose();
});

test('corrupt recovery storage loads read-only and terminal guard write failure is surfaced', async () => {
  const brokenClient = new FakeInboxClient();
  brokenClient.items = [approvalItem({ requiresConfirmation: false })];
  const broken = new InboxController({
    client: brokenClient,
    recovery: {
      read: () => {
        throw new Error('vault locked');
      },
      write: () => undefined,
    },
    now: () => NOW,
  });
  assert.equal(broken.getState().errorCode, 'inbox_recovery_unavailable');
  await broken.load();
  assert.equal(broken.getState().phase, 'ready');
  assert.equal(broken.getState().errorCode, 'inbox_recovery_unavailable');
  assert.equal(
    (
      await broken.submit({
        operationId: OP.operation1,
        itemId: 'approval-1',
        expectedRevision: 3,
        action: 'approve',
        values: {},
      })
    ).reason,
    'recovery_unavailable',
  );
  assert.equal(brokenClient.submissions.length, 0);
  await broken.dispose();

  const client = new FakeInboxClient();
  client.items = [approvalItem({ requiresConfirmation: false })];
  client.receipts.push({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  const backing = new MemoryInboxRecoveryStore();
  let writes = 0;
  const warning = new InboxController({
    client,
    recovery: {
      read: () => backing.read(),
      write: (guards) => {
        writes += 1;
        if (writes > 1) throw new Error('storage unavailable');
        backing.write(guards);
      },
    },
    now: () => NOW,
  });
  await warning.load();
  const result = await warning.submit({
    operationId: OP.duplicate,
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.warning, 'inbox_recovery_unavailable');
  assert.equal(warning.getState().errorCode, 'inbox_recovery_unavailable');
  assert.equal(warning.getState().items[0]?.status, 'resolved');
  await warning.refresh();
  assert.equal(warning.getState().items[0]?.status, 'outcome_unknown');
  await warning.dispose();
});
