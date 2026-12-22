import { applyWorkEvent, isWorkCursor, snapshotToState } from './workState';
import { parseWorkEventEnvelope, parseWorkGatewayEvent } from './validation';
import {
  INITIAL_WORK_STATE,
  type WorkCursor,
  type WorkErrorCode,
  type WorkGatewayClient,
  type WorkGatewaySubscription,
  type WorkState,
} from './types';

function nextCursor(state: WorkState, sequence: number): WorkCursor {
  return Object.freeze({
    epoch: state.cursor!.epoch,
    sequence,
  });
}

export class WorkController {
  private readonly client: WorkGatewayClient;
  private readonly listeners = new Set<(state: WorkState) => void>();
  private state: WorkState = INITIAL_WORK_STATE;
  private generation = 0;
  private subscription: WorkGatewaySubscription | null = null;
  private resyncPromise: Promise<void> | null = null;

  constructor(client: WorkGatewayClient) {
    this.client = client;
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
    await this.load(this.state.hosts.length > 0 ? 'resyncing' : 'loading');
  }

  async reconnect(): Promise<void> {
    await this.refresh();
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
      this.setFailure('subscription_failed', this.state.hosts.length > 0);
      return;
    }
    this.setState({
      ...this.state,
      phase,
      errorCode: null,
      cached: this.state.hosts.length > 0,
    });
    let snapshot;
    try {
      snapshot = await this.client.fetchSnapshot({ cursor: this.state.cursor });
    } catch {
      if (generation !== this.generation || this.isDisposed()) return;
      this.setFailure('snapshot_failed', this.state.hosts.length > 0);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const nextState = snapshotToState(snapshot);
    if (!nextState || !isWorkCursor(nextState.cursor)) {
      this.setFailure('malformed_snapshot', this.state.hosts.length > 0);
      return;
    }
    this.setState(nextState);
    try {
      const subscription = await this.client.subscribe({
        cursor: nextState.cursor!,
        onEvent: (event) => this.handleEvent(generation, event),
        onDisconnect: () => this.handleDisconnect(generation),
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
    } catch {
      if (generation !== this.generation || this.isDisposed()) return;
      this.setState({
        ...this.state,
        phase: 'offline',
        cached: true,
        errorCode: 'subscription_failed',
      });
    }
  }

  private handleEvent(generation: number, event: unknown): void {
    if (
      generation !== this.generation ||
      this.state.phase === 'disposed' ||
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
    if (envelope.epoch !== this.state.cursor.epoch) {
      this.scheduleResync('event_epoch_mismatch');
      return;
    }
    if (envelope.sequence <= this.state.cursor.sequence) return;
    if (envelope.sequence !== this.state.cursor.sequence + 1) {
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
    this.setState({
      ...applied.state,
      cursor: nextCursor(this.state, parsed.sequence),
      errorCode: null,
    });
  }

  private handleDisconnect(generation: number): void {
    if (
      generation !== this.generation ||
      this.state.phase === 'disposed' ||
      this.state.phase === 'offline'
    ) {
      return;
    }
    this.subscription = null;
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: this.state.hosts.length > 0,
    });
  }

  private scheduleResync(code: WorkErrorCode): void {
    if (this.resyncPromise) return;
    this.setState({
      ...this.state,
      phase: 'resyncing',
      cached: this.state.hosts.length > 0,
      errorCode: code,
    });
    this.resyncPromise = this.load('resyncing').finally(() => {
      this.resyncPromise = null;
    });
  }

  private setFailure(code: WorkErrorCode, cached: boolean): void {
    this.setState({
      ...this.state,
      phase: cached ? 'offline' : 'error',
      cached,
      errorCode: code,
    });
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
    this.state = Object.freeze({ ...next });
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}
