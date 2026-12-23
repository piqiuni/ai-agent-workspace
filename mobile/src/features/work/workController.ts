import { applyWorkEvent, isWorkCursor, snapshotToState } from './workState';
import { parseWorkEventEnvelope, parseWorkGatewayEvent } from './validation';
import { gatewayIdentityKey, type GatewayIdentity } from './gatewayIdentity';
import { classifyGatewayFailure } from '../../shared/gatewayFailure';
import { blockingWorkErrorCode } from '../../shared/sourceTerminal';
import {
  INITIAL_WORK_STATE,
  type WorkCursor,
  type WorkErrorCode,
  type WorkGatewayClient,
  type WorkGatewaySubscription,
  type WorkResyncReason,
  type WorkState,
} from './types';

function nextCursor(event: { readonly streamId: string; readonly epoch: string; readonly seq: number }): WorkCursor {
  return Object.freeze({ streamId: event.streamId, epoch: event.epoch, seq: event.seq });
}

function errorCodeForFailure(
  kind: Exclude<
    NonNullable<ReturnType<typeof classifyGatewayFailure>>,
    'offline' | 'revoked' | 'auth-rejected'
  >,
): WorkErrorCode {
  if (kind === 'permission-denied') return 'permission_denied';
  if (kind === 'unsupported') return 'unsupported';
  if (kind === 'incompatible') return 'incompatible';
  return 'unknown_result';
}

export class WorkController {
  private readonly client: WorkGatewayClient;
  private readonly identity: GatewayIdentity | null;
  private readonly scopeKey: string | null;
  private readonly listeners = new Set<(state: WorkState) => void>();
  private state: WorkState;
  private generation = 0;
  private subscription: WorkGatewaySubscription | null = null;
  private resyncPromise: Promise<void> | null = null;

  constructor(client: WorkGatewayClient, identity: GatewayIdentity | null = null) {
    this.client = client;
    this.identity = identity;
    this.scopeKey = gatewayIdentityKey(identity);
    this.state = Object.freeze({
      ...INITIAL_WORK_STATE,
      identity,
      scopeKey: this.scopeKey,
    });
  }

  getState(): WorkState {
    return this.state;
  }

  subscribe(listener: (state: WorkState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.state.phase === 'disposed') return;
    await this.load('loading');
  }

  async refresh(): Promise<void> {
    if (this.state.phase === 'disposed') return;
    await this.load(this.state.revision > 0 ? 'resyncing' : 'loading');
  }

  async reconnect(): Promise<void> {
    await this.refresh();
  }

  disconnect(): void {
    if (this.state.phase === 'disposed' || this.state.phase === 'revoked') return;
    this.generation += 1;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // The connection is already fenced; closing is best effort during invalidation.
      }
    }
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: this.state.revision > 0,
      errorCode: null,
    });
  }

  revoke(): void {
    if (this.state.phase === 'disposed') return;
    this.generation += 1;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // Revocation clears local data even if the stale subscription cannot close.
      }
    }
    this.resyncPromise = null;
    this.setState({
      ...this.state,
      phase: 'revoked',
      hosts: Object.freeze([]),
      attention: Object.freeze([]),
      cursor: null,
      errorCode: 'authorization_revoked',
      cached: false,
      revision: this.state.revision + 1,
    });
  }

  block(reason: string): void {
    if (this.state.phase === 'disposed') return;
    const errorCode = blockingWorkErrorCode(reason);
    if (!errorCode) return;
    this.generation += 1;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // The terminal source state already fences the old subscription.
      }
    }
    this.resyncPromise = null;
    this.setState({
      ...this.state,
      phase: 'error',
      hosts: Object.freeze([]),
      attention: Object.freeze([]),
      cursor: null,
      errorCode,
      cached: false,
      revision: this.state.revision + 1,
    });
  }

  async dispose(): Promise<void> {
    if (this.state.phase === 'disposed') return;
    this.generation += 1;
    await this.closeSubscription();
    this.setState({ ...this.state, phase: 'disposed' });
    this.listeners.clear();
  }

  private async load(phase: 'loading' | 'resyncing'): Promise<void> {
    const generation = ++this.generation;
    const closed = await this.closeSubscription();
    if (generation !== this.generation || this.isDisposed()) return;
    if (!closed) {
      this.setFailure('subscription_failed', this.state.revision > 0);
      return;
    }
    this.setState({
      ...this.state,
      phase,
      errorCode: null,
      cached: this.state.revision > 0,
    });
    let snapshot;
    try {
      snapshot = await this.client.fetchSnapshot({ cursor: this.state.cursor });
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      this.setGatewayFailure(error);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const nextState = snapshotToState(snapshot, this.identity);
    if (!nextState || !isWorkCursor(nextState.cursor)) {
      this.setFailure('malformed_snapshot', this.state.revision > 0);
      return;
    }
    this.setState(nextState);
    try {
      const subscription = await this.client.subscribe({
        cursor: nextState.cursor!,
        onEvent: (event) => this.handleEvent(generation, event),
        onDisconnect: () => this.handleDisconnect(generation),
        onResync: (reason) => this.handleResync(generation, reason),
      });
      if (generation !== this.generation || this.isDisposed()) {
        try {
          await subscription.close();
        } catch {
          // The stale subscription is already detached; closing cannot affect current state.
        }
        return;
      }
      this.subscription = subscription;
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      const kind = classifyGatewayFailure(error);
      if (
        kind === 'permission-denied' ||
        kind === 'unsupported' ||
        kind === 'incompatible' ||
        kind === 'unknown-result'
      ) {
        this.setFailure(errorCodeForFailure(kind), false);
      } else if (kind === 'revoked' || kind === 'auth-rejected') {
        this.revoke();
      } else {
        this.setState({
          ...this.state,
          phase: 'offline',
          cached: this.state.revision > 0,
          errorCode: kind === 'offline' ? null : 'subscription_failed',
        });
      }
    }
  }

  private handleEvent(generation: number, event: unknown): void {
    if (
      generation !== this.generation ||
      this.state.phase === 'disposed' ||
      this.state.phase === 'revoked' ||
      this.state.phase === 'offline' ||
      this.state.phase === 'resyncing' ||
      !this.state.cursor
    ) {
      return;
    }
    const envelope = parseWorkEventEnvelope(event);
    if (!envelope) {
      this.scheduleResync('event_invalid');
      return;
    }
    if (envelope.streamId !== this.state.cursor.streamId) {
      this.scheduleResync('event_stream_mismatch');
      return;
    }
    if (envelope.epoch !== this.state.cursor.epoch) {
      this.scheduleResync('event_epoch_mismatch');
      return;
    }
    if (envelope.seq <= this.state.cursor.seq) return;
    if (envelope.seq !== this.state.cursor.seq + 1) {
      this.scheduleResync('event_gap');
      return;
    }
    const parsed = parseWorkGatewayEvent(event);
    if (!parsed) {
      this.scheduleResync('event_invalid');
      return;
    }
    const applied = applyWorkEvent(this.state, parsed);
    if (applied.errorCode) {
      this.scheduleResync(applied.errorCode);
      return;
    }
    const cursor = nextCursor(parsed);
    this.setState({
      ...applied.state,
      cursor,
      errorCode: null,
    });
    this.ackAccepted(generation, cursor);
  }

  private handleDisconnect(generation: number): void {
    if (
      generation !== this.generation ||
      this.state.phase === 'disposed' ||
      this.state.phase === 'revoked' ||
      this.state.phase === 'offline'
    ) {
      return;
    }
    this.subscription = null;
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: this.state.revision > 0,
    });
  }

  private handleResync(generation: number, reason: WorkResyncReason): void {
    if (
      generation !== this.generation ||
      this.state.phase === 'disposed' ||
      this.state.phase === 'revoked' ||
      this.state.phase === 'offline'
    ) {
      return;
    }
    this.scheduleResync(
      reason === 'epoch_changed' ? 'event_epoch_mismatch' : reason,
    );
  }

  private scheduleResync(code: WorkErrorCode): void {
    if (this.resyncPromise || this.isDisposed() || this.state.phase === 'revoked') return;
    this.setState({
      ...this.state,
      phase: 'resyncing',
      cached: this.state.revision > 0,
      errorCode: code,
    });
    this.resyncPromise = this.load('resyncing').finally(() => {
      this.resyncPromise = null;
    });
  }

  private setFailure(code: WorkErrorCode, cached: boolean): void {
    const terminal =
      code === 'permission_denied' ||
      code === 'unsupported' ||
      code === 'incompatible' ||
      code === 'unknown_result';
    this.setState({
      ...this.state,
      phase: cached ? 'offline' : 'error',
      ...(terminal ? { hosts: Object.freeze([]), attention: Object.freeze([]), cursor: null } : {}),
      cached,
      errorCode: code,
    });
  }

  private setGatewayFailure(error: unknown): void {
    const kind = classifyGatewayFailure(error);
    if (kind === 'revoked' || kind === 'auth-rejected') {
      this.revoke();
      return;
    }
    if (kind === 'offline') {
      this.setState({
        ...this.state,
        phase: 'offline',
        cached: this.state.revision > 0,
        errorCode: null,
      });
      return;
    }
    if (
      kind === 'permission-denied' ||
      kind === 'unsupported' ||
      kind === 'incompatible' ||
      kind === 'unknown-result'
    ) {
      this.setFailure(errorCodeForFailure(kind), false);
      return;
    }
    this.setFailure('snapshot_failed', this.state.revision > 0);
  }

  private ackAccepted(generation: number, cursor: WorkCursor): void {
    const subscription = this.subscription;
    if (!subscription || typeof subscription.ack !== 'function') {
      this.scheduleResync('ack_failed');
      return;
    }
    try {
      const result = subscription.ack(cursor);
      if (result && typeof (result as Promise<void>).then === 'function') {
        void Promise.resolve(result).catch(() => {
          if (generation === this.generation && !this.isDisposed()) {
            this.scheduleResync('ack_failed');
          }
        });
      }
    } catch {
      this.scheduleResync('ack_failed');
    }
  }

  private async closeSubscription(): Promise<boolean> {
    const subscription = this.subscription;
    this.subscription = null;
    if (!subscription) return true;
    try {
      await subscription.close();
      return true;
    } catch {
      return false;
    }
  }

  private setState(next: WorkState): void {
    if (this.state.phase === 'disposed') return;
    this.state = Object.freeze({
      ...next,
      identity: this.identity,
      scopeKey: this.scopeKey,
    });
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}
