import type { ScenarioId } from '../../domain/types';
import type {
  InboxGatewayClient,
  InboxReceipt,
  InboxSubmission,
  MobileInboxItem,
} from './types';

function fixtureItems(now: number): MobileInboxItem[] {
  return [
    {
      id: 'attention-command',
      kind: 'approval',
      title: 'Approve workspace checks',
      summary: 'Run the mobile typecheck and contract tests before committing this change.',
      sessionId: 'session-mobile',
      workspaceLabel: 'sovrel-core',
      hostLabel: 'Studio PC',
      createdAt: now - 2 * 60_000,
      expiresAt: now + 10 * 60_000,
      severity: 'warning',
      allowedActions: ['approve', 'deny'],
      requiresConfirmation: true,
      revision: 3,
      status: 'open',
      form: [],
    },
    {
      id: 'attention-input',
      kind: 'user-input',
      title: 'Choose how to continue',
      summary: 'Confirm the target and add a short note before the Agent resumes.',
      sessionId: 'session-relay',
      workspaceLabel: 'sovrel-core',
      hostLabel: 'Studio PC',
      createdAt: now - 5 * 60_000,
      expiresAt: now + 15 * 60_000,
      severity: 'warning',
      allowedActions: ['respond'],
      requiresConfirmation: false,
      revision: 1,
      status: 'open',
      form: [
        {
          id: 'target',
          label: 'Target',
          type: 'select',
          required: true,
          options: ['staging', 'production'],
        },
        {
          id: 'note',
          label: 'Note',
          type: 'textarea',
          required: true,
          maxLength: 240,
        },
        {
          id: 'confirm',
          label: 'I understand this response is final',
          type: 'boolean',
          required: true,
        },
      ],
    },
    {
      id: 'attention-expired',
      kind: 'approval',
      title: 'Expired command approval',
      summary: 'This request can no longer be changed and is shown as historical evidence.',
      sessionId: 'session-mobile',
      workspaceLabel: 'sovrel-core',
      hostLabel: 'Studio PC',
      createdAt: now - 60_000,
      expiresAt: now - 1_000,
      severity: 'warning',
      allowedActions: ['approve', 'deny'],
      requiresConfirmation: true,
      revision: 2,
      status: 'open',
      form: [],
    },
    {
      id: 'attention-failed',
      kind: 'failure',
      title: 'Relay build failed',
      summary: 'Open the original session for the error and explicit next action.',
      sessionId: 'session-relay',
      workspaceLabel: 'sovrel-core',
      hostLabel: 'Studio PC',
      createdAt: now - 9 * 60_000,
      expiresAt: null,
      severity: 'danger',
      allowedActions: [],
      requiresConfirmation: false,
      revision: 4,
      status: 'open',
      form: [],
    },
    {
      id: 'attention-unknown',
      kind: 'unknown',
      title: 'Command result is unknown',
      summary: 'The connection closed after dispatch. Check the original session before a new action.',
      sessionId: 'session-bench',
      workspaceLabel: 'sovrel-bench',
      hostLabel: 'Build Host',
      createdAt: now - 12 * 60_000,
      expiresAt: null,
      severity: 'danger',
      allowedActions: [],
      requiresConfirmation: false,
      revision: 2,
      status: 'outcome_unknown',
      form: [],
    },
    {
      id: 'attention-complete',
      kind: 'completion',
      title: 'Capability review completed',
      summary: 'The Agent finished with no unresolved tool calls.',
      sessionId: 'session-agy',
      workspaceLabel: 'provider-controls',
      hostLabel: 'Studio PC',
      createdAt: now - 31 * 60_000,
      expiresAt: null,
      severity: 'normal',
      allowedActions: [],
      requiresConfirmation: false,
      revision: 5,
      status: 'resolved',
      form: [],
    },
  ];
}

export function createFixtureInboxGateway(scenarioId: ScenarioId): InboxGatewayClient {
  let items: Map<string, MobileInboxItem> | null = null;
  let listCalls = 0;
  const receipts = new Map<string, InboxReceipt>();

  const currentItems = (now: number) => {
    if (!items) {
      items = new Map(fixtureItems(now).map((item) => [item.id, item]));
    }
    return items;
  };

  return {
    list({ now }) {
      if (scenarioId === 'loading') {
        return new Promise<readonly MobileInboxItem[]>(() => undefined);
      }
      if (scenarioId === 'error') {
        return Promise.reject(Object.assign(new Error('inbox unavailable'), { code: 'inbox_unavailable' }));
      }
      if (scenarioId === 'empty') return Promise.resolve([]);
      listCalls += 1;
      if (scenarioId === 'offline' && listCalls > 1) {
        return Promise.reject(Object.assign(new Error('transport offline'), { code: 'transport_offline' }));
      }
      return Promise.resolve([...currentItems(now).values()]);
    },
    submit(input: InboxSubmission) {
      const recorded = receipts.get(input.operationId);
      if (recorded) return Promise.resolve(recorded);
      const current = currentItems(Date.now()).get(input.itemId);
      if (!current) {
        return Promise.resolve({
          operationId: input.operationId,
          itemId: input.itemId,
          revision: 1,
          status: 'rejected',
        } satisfies InboxReceipt);
      }
      if (current.revision !== input.expectedRevision || current.status !== 'open') {
        return Promise.resolve({
          operationId: input.operationId,
          itemId: input.itemId,
          revision: current.revision,
          status: 'rejected',
        } satisfies InboxReceipt);
      }
      if (current.expiresAt !== null && current.expiresAt <= Date.now()) {
        currentItems(Date.now()).set(current.id, { ...current, status: 'expired' });
        return Promise.resolve({
          operationId: input.operationId,
          itemId: input.itemId,
          revision: current.revision,
          status: 'expired',
        } satisfies InboxReceipt);
      }
      const receipt: InboxReceipt = {
        operationId: input.operationId,
        itemId: input.itemId,
        revision: current.revision + 1,
        status: 'resolved',
      };
      receipts.set(input.operationId, receipt);
      currentItems(Date.now()).set(current.id, {
        ...current,
        revision: receipt.revision,
        status: 'resolved',
      });
      return Promise.resolve(receipt);
    },
  };
}
