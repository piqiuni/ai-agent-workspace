import assert from 'node:assert/strict';
import test from 'node:test';
import { InboxController } from '../src/features/inbox/inboxController';
import type {
  InboxConfirmationProvider,
  InboxGatewayClient,
  InboxReceipt,
  InboxSubmission,
  MobileInboxItem,
} from '../src/features/inbox/types';

const NOW = 1_800_000_000_000;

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
  decision: { approved: boolean; evidence: string | null } = {
    approved: true,
    evidence: 'biometric-proof-1',
  };

  async confirm(input: Parameters<InboxConfirmationProvider['confirm']>[0]) {
    this.calls.push(input);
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
    operationId: 'operation-1',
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
    operationId: 'operation-1',
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  assert.equal(result.ok, true);
  assert.equal(confirmation.calls.length, 1);
  assert.deepEqual(confirmation.calls[0], {
    itemId: 'approval-1',
    action: 'approve',
    operationId: 'operation-1',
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
    operationId: 'operation-duplicate',
    itemId: 'approval-1',
    revision: 4,
    status: 'resolved',
  });
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const first = await controller.submit({
    operationId: 'operation-duplicate',
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  const second = await controller.submit({
    operationId: 'operation-duplicate',
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  const conflict = await controller.submit({
    operationId: 'operation-duplicate',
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
        operationId: 'input-invalid-1',
        itemId: 'input-1',
        expectedRevision: 3,
        action: 'respond',
        values: {
          environment: 'staging',
          note: 'ready',
          confirm: false,
        },
      })
    ).reason,
    'form_invalid',
  );
  assert.equal(
    (
      await controller.submit({
        operationId: 'input-invalid-2',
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
        operationId: 'input-invalid-3',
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
        operationId: 'wrong-action',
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
        operationId: 'stale-revision',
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
        operationId: 'confirm-denied',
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
        operationId: 'offline-operation',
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
      operationId: 'rejected-operation',
      itemId: 'approval-1',
      revision: 4,
      status: 'rejected',
    },
    {
      operationId: 'expired-operation',
      itemId: 'input-1',
      revision: 4,
      status: 'expired',
    },
  );
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const rejected = await controller.submit({
    operationId: 'rejected-operation',
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'deny',
    values: {},
  });
  assert.equal(rejected.reason, 'gateway_rejected');
  assert.equal(controller.getState().items.find((item) => item.id === 'approval-1')?.status, 'open');
  const expired = await controller.submit({
    operationId: 'expired-operation',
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
    operationId: 'unknown-operation',
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'approve',
    values: {},
  });
  assert.equal(first.reason, 'outcome_unknown');
  assert.equal(unknown.getState().items[0]?.status, 'outcome_unknown');
  assert.equal(unknown.getState().errorCode, 'outcome_unknown');
  const duplicate = await unknown.submit({
    operationId: 'unknown-operation',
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
    operationId: 'concurrent-operation',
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
    operationId: 'concurrent-operation',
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
      operationId: 'rejected-duplicate',
      itemId: 'approval-1',
      revision: 4,
      status: 'rejected',
    },
    {
      operationId: 'expired-duplicate',
      itemId: 'input-1',
      revision: 4,
      status: 'expired',
    },
  );
  const confirmation = new FakeConfirmation();
  const controller = new InboxController({ client, confirmation, now: () => NOW });
  await controller.load();
  const rejectedInput = {
    operationId: 'rejected-duplicate',
    itemId: 'approval-1',
    expectedRevision: 3,
    action: 'deny' as const,
    values: {},
  };
  assert.equal((await controller.submit(rejectedInput)).reason, 'gateway_rejected');
  assert.equal((await controller.submit(rejectedInput)).reason, 'gateway_rejected');
  const expiredInput = {
    operationId: 'expired-duplicate',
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
    operationId: 'sensitive-result',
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
