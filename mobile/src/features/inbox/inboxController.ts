import {
  isInboxGatewayClient,
  validateInboxForm,
  validateInboxItems,
  validateInboxReceipt,
} from './inboxValidation';
import {
  EMPTY_INBOX_STATE,
  type InboxAction,
  type InboxActionResult,
  type InboxConfirmationProvider,
  type InboxFormValue,
  type InboxGatewayClient,
  type InboxState,
  type MobileInboxItem,
} from './types';

interface OperationRecord {
  readonly fingerprint: string;
  outcome: 'submitting' | 'resolved' | 'rejected' | 'expired' | 'outcome_unknown';
}

function stableValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`)
    .join(',')}}`;
}

function operationFingerprint(input: {
  readonly itemId: string;
  readonly expectedRevision: number;
  readonly action: InboxAction;
  readonly values: Readonly<Record<string, InboxFormValue>>;
}): string {
  return stableValue(input);
}

export class InboxController {
  private readonly client: InboxGatewayClient;
  private readonly confirmation: InboxConfirmationProvider | null;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: InboxState) => void>();
  private readonly operations = new Map<string, OperationRecord>();
  private activeIntent: { readonly operationId: string; readonly fingerprint: string } | null = null;
  private state: InboxState = EMPTY_INBOX_STATE;
  private generation = 0;

  constructor(options: {
    readonly client: InboxGatewayClient;
    readonly confirmation?: InboxConfirmationProvider;
    readonly now?: () => number;
  }) {
    if (!options || !isInboxGatewayClient(options.client)) {
      throw new TypeError('invalid_inbox_client');
    }
    this.client = options.client;
    this.confirmation = options.confirmation ?? null;
    this.now = options.now ?? Date.now;
  }

  getState(): InboxState {
    return this.state;
  }

  subscribe(listener: (state: InboxState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isDisposed()) return;
    const generation = ++this.generation;
    this.setState({
      ...this.state,
      phase: this.state.items.length ? this.state.phase : 'loading',
      errorCode: null,
    });
    try {
      const items = validateInboxItems(await this.client.list({ now: this.now() }));
      if (!items) {
        if (generation === this.generation && !this.isDisposed()) {
          this.setState({ ...this.state, phase: 'error', errorCode: 'inbox_invalid' });
        }
        return;
      }
      if (generation !== this.generation || this.isDisposed()) return;
      this.setState({
        ...this.state,
        phase: 'ready',
        items: this.expireItems(items),
        actingItemId: null,
        errorCode: null,
        revision: this.state.revision + 1,
      });
    } catch {
      if (generation === this.generation && !this.isDisposed()) {
        this.setState({
          ...this.state,
          phase: this.state.items.length ? 'offline' : 'error',
          errorCode: 'inbox_unavailable',
        });
      }
    }
  }

  async refresh(): Promise<void> {
    await this.load();
  }

  markOffline(): void {
    if (this.isDisposed()) return;
    this.setState({ ...this.state, phase: 'offline' });
  }

  async submit(input: {
    readonly operationId: string;
    readonly itemId: string;
    readonly expectedRevision: number;
    readonly action: InboxAction;
    readonly values: Readonly<Record<string, InboxFormValue>>;
  }): Promise<InboxActionResult> {
    if (this.isDisposed()) return this.result(false, input.itemId, 'item_not_open');
    if (
      typeof input.operationId !== 'string' ||
      input.operationId.length < 1 ||
      input.operationId.length > 160 ||
      /[\u0000-\u001f\u007f]/.test(input.operationId)
    ) {
      return this.result(false, input.itemId, 'operation_conflict');
    }
    const fingerprint = operationFingerprint(input);
    const previous = this.operations.get(input.operationId);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return this.result(false, input.itemId, 'operation_conflict');
      }
      if (previous.outcome === 'resolved') return this.result(true, input.itemId);
      if (previous.outcome === 'rejected') {
        return this.result(false, input.itemId, 'gateway_rejected');
      }
      if (previous.outcome === 'expired') return this.result(false, input.itemId, 'expired');
      if (previous.outcome === 'outcome_unknown') {
        return this.result(false, input.itemId, 'outcome_unknown');
      }
      return this.result(false, input.itemId, 'item_not_open');
    }
    if (this.state.phase !== 'ready') return this.result(false, input.itemId, 'offline');
    if (this.activeIntent || this.state.actingItemId) {
      return this.result(false, input.itemId, 'item_not_open');
    }
    const item = this.state.items.find((entry) => entry.id === input.itemId);
    if (!item) return this.result(false, input.itemId, 'item_missing');
    if (item.expiresAt !== null && item.expiresAt <= this.now()) {
      this.replaceItem(item.id, { ...item, status: 'expired' });
      return this.result(false, item.id, 'expired');
    }
    if (item.status !== 'open' || item.revision !== input.expectedRevision) {
      return this.result(false, item.id, 'item_not_open');
    }
    if (!item.allowedActions.includes(input.action)) {
      return this.result(false, item.id, 'action_not_allowed');
    }
    const values = Object.freeze({ ...input.values });
    const validValues =
      input.action === 'respond'
        ? validateInboxForm(item.form, values)
        : Object.keys(values).length === 0;
    if (!validValues) return this.result(false, item.id, 'form_invalid');

    let confirmationEvidence: string | null = null;
    if (item.requiresConfirmation) {
      if (!this.confirmation) {
        return this.result(false, item.id, 'confirmation_unavailable');
      }
      this.activeIntent = { operationId: input.operationId, fingerprint };
      try {
        const confirmation = await this.confirmation.confirm({
          itemId: item.id,
          action: input.action,
          operationId: input.operationId,
          risk: 'high',
        });
        if (!confirmation?.approved) {
          return this.result(false, item.id, 'confirmation_denied');
        }
        if (
          typeof confirmation.evidence !== 'string' ||
          confirmation.evidence.length < 1 ||
          confirmation.evidence.length > 4_096 ||
          /[\u0000-\u001f\u007f]/.test(confirmation.evidence)
        ) {
          return this.result(false, item.id, 'confirmation_unavailable');
        }
        confirmationEvidence = confirmation.evidence;
      } catch {
        return this.result(false, item.id, 'confirmation_unavailable');
      } finally {
        this.activeIntent = null;
      }
      if (this.state.phase !== 'ready' || this.isDisposed()) {
        return this.result(false, item.id, 'offline');
      }
    } else if (this.state.phase !== 'ready' || this.isDisposed()) {
      return this.result(false, item.id, 'offline');
    }

    const operation: OperationRecord = { fingerprint, outcome: 'submitting' };
    this.operations.set(input.operationId, operation);
    this.replaceItem(item.id, { ...item, status: 'acting' });
    this.setState({ ...this.state, actingItemId: item.id, errorCode: null });
    try {
      const receipt = validateInboxReceipt(
        await this.client.submit({
          operationId: input.operationId,
          itemId: item.id,
          expectedRevision: input.expectedRevision,
          action: input.action,
          values,
          confirmationEvidence,
        }),
        { operationId: input.operationId, itemId: item.id },
      );
      if (!receipt) {
        operation.outcome = 'outcome_unknown';
        return this.finishUnknown(item.id);
      }
      if (receipt.status === 'resolved') {
        operation.outcome = 'resolved';
        this.replaceItem(item.id, {
          ...item,
          revision: receipt.revision,
          status: 'resolved',
        });
        this.setState({ ...this.state, actingItemId: null, errorCode: null });
        return this.result(true, item.id);
      }
      if (receipt.status === 'expired') {
        operation.outcome = 'expired';
        this.replaceItem(item.id, { ...item, status: 'expired' });
        this.setState({ ...this.state, actingItemId: null, errorCode: 'item_expired' });
        return this.result(false, item.id, 'expired');
      }
      if (receipt.status === 'rejected') {
        operation.outcome = 'rejected';
        this.replaceItem(item.id, { ...item, status: 'open', revision: receipt.revision });
        this.setState({ ...this.state, actingItemId: null, errorCode: 'gateway_rejected' });
        return this.result(false, item.id, 'gateway_rejected');
      }
      operation.outcome = 'outcome_unknown';
      return this.finishUnknown(item.id);
    } catch {
      operation.outcome = 'outcome_unknown';
      return this.finishUnknown(item.id);
    }
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.activeIntent = null;
    this.setState({ ...this.state, phase: 'disposed', actingItemId: null });
    this.listeners.clear();
  }

  private finishUnknown(itemId: string): InboxActionResult {
    const current = this.state.items.find((entry) => entry.id === itemId);
    if (current) this.replaceItem(itemId, { ...current, status: 'outcome_unknown' });
    this.setState({
      ...this.state,
      actingItemId: null,
      errorCode: 'outcome_unknown',
    });
    return this.result(false, itemId, 'outcome_unknown');
  }

  private expireItems(items: readonly MobileInboxItem[]): readonly MobileInboxItem[] {
    const now = this.now();
    return Object.freeze(
      items.map((item) =>
        item.expiresAt !== null && item.expiresAt <= now && item.status === 'open'
          ? Object.freeze({ ...item, status: 'expired' as const })
          : item,
      ),
    );
  }

  private replaceItem(itemId: string, replacement: MobileInboxItem): void {
    this.setState({
      ...this.state,
      items: Object.freeze(
        this.state.items.map((item) => (item.id === itemId ? Object.freeze(replacement) : item)),
      ),
      revision: this.state.revision + 1,
    });
  }

  private result(
    ok: boolean,
    itemId: string,
    reason?: InboxActionResult['reason'],
  ): InboxActionResult {
    return Object.freeze({ ok, itemId, ...(reason ? { reason } : {}) });
  }

  private setState(next: InboxState): void {
    if (this.isDisposed()) return;
    this.state = Object.freeze({ ...next });
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}
