import {
  isInboxGatewayClient,
  isInboxOperationId,
  validateInboxForm,
  validateInboxReceipt,
  validateInboxSnapshot,
} from './inboxValidation';
import {
  EMPTY_INBOX_STATE,
  type InboxAction,
  type InboxActionResult,
  type InboxConfirmationProvider,
  type InboxFormValue,
  type InboxGatewayClient,
  type InboxItemGuard,
  type InboxReceipt,
  type InboxRecoveryStore,
  type InboxState,
  type MobileInboxItem,
} from './types';
import { createMobileOperationUuid } from '../../shared/mobileOperationIds';

interface OperationRecord {
  readonly fingerprint: string;
  outcome: 'submitting' | 'resolved' | 'rejected' | 'expired' | 'outcome_unknown';
}

interface InFlightIntent {
  readonly operationId: string;
  readonly fingerprint: string;
  readonly itemId: string;
}

type SnapshotReadResult = 'ready' | 'offline' | 'invalid' | 'stale';

const GUARD_STATUSES = new Set(['resolved', 'expired', 'outcome_unknown']);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readErrorCode(error: unknown): string {
  const code =
    isRecord(error) && typeof error.code === 'string' && /^[a-z0-9-]{1,64}$/.test(error.code)
      ? error.code
      : 'unknown';
  if (code === 'offline' || code === 'transport-unavailable') return 'inbox_offline';
  if (code === 'revoked') return 'revoked';
  if (code === 'auth-rejected') return 'auth_rejected';
  if (code === 'permission-denied') return 'permission_denied';
  if (code === 'unsupported-capability' || code === 'unsupported-method') return 'unsupported';
  if (code === 'incompatible') return 'incompatible';
  if (code === 'not-ready' || code === 'no-gateway') return 'no_gateway';
  return 'inbox_unavailable';
}

function safeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function validRecoveredGuards(value: unknown): readonly InboxItemGuard[] | null {
  if (!Array.isArray(value) || value.length > 500) return null;
  const itemIds = new Set<string>();
  const guards: InboxItemGuard[] = [];
  for (const entry of value) {
    if (
      !isRecord(entry) ||
      !safeId(entry.itemId) ||
      itemIds.has(entry.itemId) ||
      !isInboxOperationId(entry.operationId) ||
      typeof entry.revision !== 'number' ||
      !Number.isSafeInteger(entry.revision) ||
      entry.revision < 1 ||
      !GUARD_STATUSES.has(entry.status as string)
    ) {
      return null;
    }
    itemIds.add(entry.itemId);
    guards.push(
      Object.freeze({
        itemId: entry.itemId,
        operationId: entry.operationId,
        revision: entry.revision,
        status: entry.status as InboxItemGuard['status'],
      }),
    );
  }
  return Object.freeze(guards);
}

export function createInboxOperationId(): string {
  return createMobileOperationUuid();
}

export class MemoryInboxRecoveryStore implements InboxRecoveryStore {
  private guards: readonly InboxItemGuard[] = Object.freeze([]);

  read(): readonly InboxItemGuard[] {
    return this.guards.map((guard) => ({ ...guard }));
  }

  write(guards: readonly InboxItemGuard[]): void {
    this.guards = Object.freeze(guards.map((guard) => Object.freeze({ ...guard })));
  }
}

export class InboxController {
  private readonly client: InboxGatewayClient;
  private readonly confirmation: InboxConfirmationProvider | null;
  private readonly recovery: InboxRecoveryStore;
  private readonly recoveryFailed: boolean;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: InboxState) => void>();
  private readonly operations = new Map<string, OperationRecord>();
  private guards = new Map<string, InboxItemGuard>();
  private inFlight: InFlightIntent | null = null;
  private state: InboxState = EMPTY_INBOX_STATE;
  private generation = 0;

  constructor(options: {
    readonly client: InboxGatewayClient;
    readonly confirmation?: InboxConfirmationProvider;
    readonly recovery?: InboxRecoveryStore;
    readonly now?: () => number;
  }) {
    if (!options || !isInboxGatewayClient(options.client)) {
      throw new TypeError('invalid_inbox_client');
    }
    const recovery = options.recovery ?? new MemoryInboxRecoveryStore();
    let saved: readonly InboxItemGuard[] | null = null;
    try {
      saved = validRecoveredGuards(recovery.read());
    } catch {
      saved = null;
    }
    this.client = options.client;
    this.confirmation = options.confirmation ?? null;
    this.recovery = recovery;
    this.recoveryFailed = saved === null;
    this.now = options.now ?? Date.now;
    if (saved) {
      for (const guard of saved) this.guards.set(guard.itemId, guard);
    } else {
      this.state = Object.freeze({
        ...EMPTY_INBOX_STATE,
        errorCode: 'inbox_recovery_unavailable',
      });
    }
  }

  getState(): InboxState {
    return this.state;
  }

  subscribe(listener: (state: InboxState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isDisposed() || this.inFlight) return;
    await this.fetchSnapshot();
  }

  async refresh(): Promise<void> {
    await this.load();
  }

  markOffline(): void {
    if (this.isDisposed()) return;
    this.setState({
      ...this.state,
      phase: 'offline',
      errorCode: this.recoveryFailed ? 'inbox_recovery_unavailable' : 'inbox_offline',
    });
  }

  async submit(input: {
    readonly operationId: string;
    readonly itemId: string;
    readonly expectedRevision: number;
    readonly action: InboxAction;
    readonly values: Readonly<Record<string, InboxFormValue>>;
  }): Promise<InboxActionResult> {
    if (this.isDisposed()) return this.result(false, input.itemId, 'item_not_open');
    if (!isInboxOperationId(input.operationId)) {
      return this.result(false, input.itemId, 'operation_conflict');
    }
    const fingerprint = operationFingerprint(input);
    const previous = this.operations.get(input.operationId);
    if (previous) return this.previousResult(previous, fingerprint, input.itemId);
    if (this.recoveryFailed) return this.result(false, input.itemId, 'recovery_unavailable');
    if (this.state.phase !== 'ready') return this.result(false, input.itemId, 'offline');
    if (this.inFlight || this.state.actingItemId) {
      return this.result(false, input.itemId, 'item_not_open');
    }
    const found = this.state.items.find((entry) => entry.id === input.itemId);
    if (!found) return this.result(false, input.itemId, 'item_missing');
    let item: MobileInboxItem = found;
    if (item.expiresAt !== null && item.expiresAt <= this.now()) {
      this.completeItem(item.id, { ...item, status: 'expired' }, null);
      return this.result(false, item.id, 'expired');
    }
    if (item.status !== 'open' || item.revision !== input.expectedRevision) {
      return this.result(false, item.id, 'item_not_open');
    }
    if (!item.allowedActions.includes(input.action)) {
      return this.result(false, item.id, 'action_not_allowed');
    }
    if (!isRecord(input.values)) return this.result(false, item.id, 'form_invalid');
    const values = Object.freeze({ ...input.values });
    if (!this.valuesAllowed(item, input.action, values)) {
      return this.result(false, item.id, 'form_invalid');
    }

    this.beginIntent(item, input.operationId, fingerprint);
    try {
      let confirmationEvidence: string | null = null;
      if (item.requiresConfirmation) {
        if (!this.confirmation) {
          this.endIntent(true);
          return this.result(false, item.id, 'confirmation_unavailable');
        }
        let confirmation;
        try {
          confirmation = await this.confirmation.confirm({
            itemId: item.id,
            itemTitle: item.title,
            action: input.action,
            operationId: input.operationId,
            risk: 'high',
          });
        } catch {
          this.endIntent(true);
          return this.result(false, item.id, 'confirmation_unavailable');
        }
        if (this.isDisposed()) {
          this.inFlight = null;
          return this.result(false, item.id, 'item_not_open');
        }
        if (!confirmation?.approved) {
          this.endIntent(true);
          return this.result(false, item.id, 'confirmation_denied');
        }
        const refreshed = await this.fetchSnapshot();
        if (refreshed === 'invalid') {
          this.endIntent(true);
          return this.result(false, item.id, 'snapshot_invalid');
        }
        if (refreshed !== 'ready' || this.state.phase !== 'ready') {
          this.endIntent(true);
          return this.result(false, item.id, 'offline');
        }
        const checked = this.recheck(item.id, input);
        if (!checked.ok) {
          this.endIntent(false);
          return this.result(false, item.id, checked.reason);
        }
        item = checked.item;
        if (
          typeof confirmation.evidence !== 'string' ||
          confirmation.evidence.length < 1 ||
          confirmation.evidence.length > 4_096 ||
          /[\u0000-\u001f\u007f]/.test(confirmation.evidence)
        ) {
          this.endIntent(false);
          return this.result(false, item.id, 'confirmation_unavailable');
        }
        confirmationEvidence = confirmation.evidence;
        this.markActing(item);
      } else if (this.state.phase !== 'ready' || this.isDisposed()) {
        this.endIntent(true);
        return this.result(false, item.id, 'offline');
      }

      try {
        await this.replaceGuard({
          itemId: item.id,
          operationId: input.operationId,
          revision: item.revision,
          status: 'outcome_unknown',
        });
      } catch {
        this.endIntent(true);
        return this.result(false, item.id, 'recovery_unavailable');
      }
      if (this.state.phase !== 'ready' || this.isDisposed()) {
        this.endIntent(true);
        return this.result(false, item.id, 'offline');
      }

      const operation: OperationRecord = { fingerprint, outcome: 'submitting' };
      this.operations.set(input.operationId, operation);
      let receipt: InboxReceipt | null;
      try {
        receipt = validateInboxReceipt(
          await this.client.submit({
            operationId: input.operationId,
            itemId: item.id,
            expectedRevision: input.expectedRevision,
            action: input.action,
            values,
            confirmationEvidence,
          }),
          {
            operationId: input.operationId,
            itemId: item.id,
            minimumRevision: input.expectedRevision,
          },
        );
      } catch {
        receipt = null;
      }
      if (!receipt || receipt.status === 'outcome_unknown') {
        operation.outcome = 'outcome_unknown';
        return this.finishUnknown(item.id);
      }
      if (receipt.status === 'resolved') {
        operation.outcome = 'resolved';
        const errorCode = await this.replaceGuardOrReport({
          itemId: item.id,
          operationId: input.operationId,
          revision: receipt.revision,
          status: 'resolved',
        });
        const current = this.currentItem(item.id) ?? item;
        this.completeItem(
          item.id,
          { ...current, revision: receipt.revision, status: 'resolved' },
          errorCode,
        );
        return this.result(
          true,
          item.id,
          undefined,
          errorCode ? 'inbox_recovery_unavailable' : undefined,
        );
      }
      if (receipt.status === 'expired') {
        operation.outcome = 'expired';
        const errorCode = await this.replaceGuardOrReport({
          itemId: item.id,
          operationId: input.operationId,
          revision: receipt.revision,
          status: 'expired',
        });
        const current = this.currentItem(item.id) ?? item;
        this.completeItem(
          item.id,
          { ...current, revision: receipt.revision, status: 'expired' },
          errorCode ?? 'item_expired',
        );
        return this.result(
          false,
          item.id,
          'expired',
          errorCode ? 'inbox_recovery_unavailable' : undefined,
        );
      }

      operation.outcome = 'rejected';
      try {
        await this.removeGuard(item.id);
      } catch {
        // Keeping the pre-dispatch guard is the safe outcome if persistence failed.
      }
      const refreshed = await this.fetchSnapshot();
      this.endIntent(refreshed !== 'ready');
      if (!this.isDisposed()) {
        this.setState({ ...this.state, actingItemId: null, errorCode: 'gateway_rejected' });
      }
      return this.result(false, item.id, 'gateway_rejected');
    } finally {
      if (this.clearInFlight(input.operationId)) {
        if (!this.isDisposed()) {
          this.setState({ ...this.state, actingItemId: null });
        }
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.inFlight = null;
    this.setState({ ...this.state, phase: 'disposed', actingItemId: null });
    this.listeners.clear();
  }

  private async fetchSnapshot(): Promise<SnapshotReadResult> {
    if (this.isDisposed()) return 'stale';
    const generation = ++this.generation;
    this.setState({
      ...this.state,
      phase: this.state.items.length ? this.state.phase : 'loading',
      errorCode: this.recoveryFailed ? 'inbox_recovery_unavailable' : null,
    });
    try {
      const snapshot = validateInboxSnapshot(await this.client.list({ now: this.now() }));
      if (generation !== this.generation || this.isDisposed()) return 'stale';
      if (!snapshot) {
        this.setState({
          ...this.state,
          phase: 'error',
          actingItemId: this.inFlight?.itemId ?? this.state.actingItemId,
          errorCode: 'inbox_invalid',
        });
        return 'invalid';
      }
      const authoritative = snapshot.authoritative;
      const guardedItems = await this.applyGuards(snapshot.items);
      if (generation !== this.generation || this.isDisposed()) return 'stale';
      this.setState({
        ...this.state,
        phase: authoritative ? 'ready' : 'offline',
        items: guardedItems,
        actingItemId: this.inFlight?.itemId ?? null,
        errorCode: this.recoveryFailed
          ? 'inbox_recovery_unavailable'
          : authoritative
            ? null
            : 'inbox_offline',
        revision: this.state.revision + 1,
      });
      return authoritative ? 'ready' : 'offline';
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return 'stale';
      const errorCode = readErrorCode(error);
      this.setState({
        ...this.state,
        phase: errorCode === 'inbox_offline' || this.state.items.length ? 'offline' : 'error',
        actingItemId: this.inFlight?.itemId ?? this.state.actingItemId,
        errorCode: this.recoveryFailed ? 'inbox_recovery_unavailable' : errorCode,
      });
      return 'offline';
    }
  }

  private recheck(
    itemId: string,
    input: {
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly action: InboxAction;
      readonly values: Readonly<Record<string, InboxFormValue>>;
    },
  ):
    | { readonly ok: true; readonly item: MobileInboxItem }
    | { readonly ok: false; readonly reason: NonNullable<InboxActionResult['reason']> } {
    const current = this.currentItem(itemId);
    if (!current) return { ok: false, reason: 'item_missing' };
    if (current.expiresAt !== null && current.expiresAt <= this.now()) {
      this.completeItem(itemId, { ...current, status: 'expired' }, 'item_expired');
      return { ok: false, reason: 'expired' };
    }
    if (current.status !== 'open' || current.revision !== input.expectedRevision) {
      return { ok: false, reason: 'item_not_open' };
    }
    if (!current.allowedActions.includes(input.action)) {
      return { ok: false, reason: 'action_not_allowed' };
    }
    if (!this.valuesAllowed(current, input.action, input.values)) {
      return { ok: false, reason: 'form_invalid' };
    }
    return { ok: true, item: current };
  }

  private valuesAllowed(
    item: MobileInboxItem,
    action: InboxAction,
    values: Readonly<Record<string, InboxFormValue>>,
  ): boolean {
    return action === 'respond'
      ? validateInboxForm(item.form, values)
      : Object.keys(values).length === 0;
  }

  private async applyGuards(
    items: readonly MobileInboxItem[],
  ): Promise<readonly MobileInboxItem[]> {
    const nextGuards = new Map(this.guards);
    const now = this.now();
    const output = items.map((item) => {
      const expired =
        item.expiresAt !== null && item.expiresAt <= now && item.status === 'open'
          ? Object.freeze({ ...item, status: 'expired' as const })
          : item;
      const guard = this.guards.get(item.id);
      if (!guard) return expired;
      const snapshotTerminal =
        (item.status === 'resolved' || item.status === 'expired') &&
        item.revision >= guard.revision;
      if (snapshotTerminal) {
        nextGuards.delete(item.id);
        return expired;
      }
      return Object.freeze({
        ...expired,
        status: guard.status,
        revision: Math.max(expired.revision, guard.revision),
      });
    });
    if (nextGuards.size !== this.guards.size) {
      try {
        await this.commitGuards(nextGuards);
      } catch {
        return Object.freeze(
          items.map((item) => {
            const guard = this.guards.get(item.id);
            const expired =
              item.expiresAt !== null && item.expiresAt <= now && item.status === 'open'
                ? Object.freeze({ ...item, status: 'expired' as const })
                : item;
            return guard
              ? Object.freeze({
                  ...expired,
                  status: guard.status,
                  revision: Math.max(expired.revision, guard.revision),
                })
              : expired;
          }),
        );
      }
    }
    return Object.freeze(output);
  }

  private async replaceGuard(guard: InboxItemGuard): Promise<void> {
    const next = new Map(this.guards);
    next.set(guard.itemId, Object.freeze({ ...guard }));
    await this.commitGuards(next);
  }

  private async replaceGuardOrReport(guard: InboxItemGuard): Promise<string | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.replaceGuard(guard);
        return null;
      } catch {
        // Retry once; an unresolved failure is surfaced with the authoritative receipt.
      }
    }
    return 'inbox_recovery_unavailable';
  }

  private async removeGuard(itemId: string): Promise<void> {
    if (!this.guards.has(itemId)) return;
    const next = new Map(this.guards);
    next.delete(itemId);
    await this.commitGuards(next);
  }

  private async commitGuards(next: ReadonlyMap<string, InboxItemGuard>): Promise<void> {
    if (this.recoveryFailed) throw new Error('inbox_recovery_unavailable');
    await this.recovery.write([...next.values()]);
    this.guards = new Map(next);
  }

  private previousResult(
    previous: OperationRecord,
    fingerprint: string,
    itemId: string,
  ): InboxActionResult {
    if (previous.fingerprint !== fingerprint) {
      return this.result(false, itemId, 'operation_conflict');
    }
    if (previous.outcome === 'resolved') return this.result(true, itemId);
    if (previous.outcome === 'rejected') {
      return this.result(false, itemId, 'gateway_rejected');
    }
    if (previous.outcome === 'expired') return this.result(false, itemId, 'expired');
    if (previous.outcome === 'outcome_unknown') {
      return this.result(false, itemId, 'outcome_unknown');
    }
    return this.result(false, itemId, 'item_not_open');
  }

  private beginIntent(item: MobileInboxItem, operationId: string, fingerprint: string): void {
    this.generation += 1;
    this.inFlight = { operationId, fingerprint, itemId: item.id };
    this.markActing(item);
  }

  private markActing(item: MobileInboxItem): void {
    if (this.isDisposed()) return;
    this.setState({
      ...this.state,
      items: Object.freeze(
        this.state.items.map((entry) =>
          entry.id === item.id ? Object.freeze({ ...entry, status: 'acting' as const }) : entry,
        ),
      ),
      actingItemId: item.id,
      errorCode: null,
      revision: this.state.revision + 1,
    });
  }

  private endIntent(restoreOpen: boolean): void {
    const itemId = this.inFlight?.itemId ?? null;
    this.inFlight = null;
    if (this.isDisposed()) return;
    let changed = false;
    const items = restoreOpen
      ? Object.freeze(
          this.state.items.map((item) => {
            if (item.id !== itemId || item.status !== 'acting') return item;
            changed = true;
            return Object.freeze({ ...item, status: 'open' as const });
          }),
        )
      : this.state.items;
    this.setState({
      ...this.state,
      items,
      actingItemId: null,
      revision: this.state.revision + (changed ? 1 : 0),
    });
  }

  private completeItem(
    itemId: string,
    replacement: MobileInboxItem,
    errorCode: string | null,
  ): void {
    this.inFlight = null;
    if (this.isDisposed()) return;
    this.setState({
      ...this.state,
      items: Object.freeze(
        this.state.items.map((item) =>
          item.id === itemId ? Object.freeze({ ...replacement }) : item,
        ),
      ),
      actingItemId: null,
      errorCode,
      revision: this.state.revision + 1,
    });
  }

  private finishUnknown(itemId: string): InboxActionResult {
    const current = this.currentItem(itemId);
    if (current) this.completeItem(itemId, { ...current, status: 'outcome_unknown' }, 'outcome_unknown');
    else this.endIntent(false);
    return this.result(false, itemId, 'outcome_unknown');
  }

  private currentItem(itemId: string): MobileInboxItem | undefined {
    return this.state.items.find((entry) => entry.id === itemId);
  }

  private clearInFlight(operationId: string): boolean {
    const pending: InFlightIntent | null = this.inFlight;
    if (!pending || pending.operationId !== operationId) return false;
    this.inFlight = null;
    return true;
  }

  private result(
    ok: boolean,
    itemId: string,
    reason?: InboxActionResult['reason'],
    warning?: InboxActionResult['warning'],
  ): InboxActionResult {
    return Object.freeze({
      ok,
      itemId,
      ...(reason ? { reason } : {}),
      ...(warning ? { warning } : {}),
    });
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
