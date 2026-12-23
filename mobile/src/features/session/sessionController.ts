import type {
  ResyncReason,
  StreamCursor,
} from '@sovrel/mobile-contracts';
import { gatewayIdentityKey, type GatewayIdentity } from '../work/gatewayIdentity';
import { classifyGatewayFailure } from '../../shared/gatewayFailure';
import { blockingSessionErrorCode } from '../../shared/sourceTerminal';
import {
  applySessionDelta,
  createInitialSessionState,
  prependHistoryPage,
  sessionSnapshotToState,
  snapshotToState,
} from './sessionState';
import {
  parseSessionDelta,
  parseSessionHistoryPage,
  parseSessionSnapshotEventPage,
  parseSessionStreamEvent,
} from './validation';
import {
  MAX_SESSION_ITEMS,
  type SessionGatewaySubscription,
  type SessionTranscriptItem,
  type SessionStageErrorCode,
  type SessionStageGatewayClient,
  type SessionStageState,
} from './types';

const MAX_BUFFERED_SNAPSHOTS = 4;

function freezeCursor(cursor: StreamCursor): StreamCursor {
  return Object.freeze({ streamId: cursor.streamId, epoch: cursor.epoch, seq: cursor.seq });
}

function snapshotBufferKey(cursor: StreamCursor): string {
  return `${cursor.streamId}\u0000${cursor.epoch}`;
}

function resyncCode(reason: ResyncReason): SessionStageErrorCode {
  if (reason === 'epoch_changed') return 'event_epoch_mismatch';
  return reason;
}

function errorCodeForFailure(
  kind: Exclude<
    NonNullable<ReturnType<typeof classifyGatewayFailure>>,
    'offline' | 'revoked' | 'auth-rejected'
  >,
): SessionStageErrorCode {
  if (kind === 'permission-denied') return 'permission_denied';
  if (kind === 'unsupported') return 'unsupported';
  if (kind === 'incompatible') return 'incompatible';
  return 'unknown_result';
}

interface BufferedSnapshot {
  readonly lastCursor: StreamCursor;
  readonly items: readonly SessionTranscriptItem[];
}

export class SessionController {
  private readonly client: SessionStageGatewayClient;
  private readonly sessionId: string;
  private readonly identity: GatewayIdentity | null;
  private readonly scopeKey: string | null;
  private readonly listeners = new Set<(state: SessionStageState) => void>();
  private state: SessionStageState;
  private generation = 0;
  private snapshotGeneration = 0;
  private subscription: SessionGatewaySubscription | null = null;
  private subscriptionId: string | null = null;
  private resyncPromise: Promise<void> | null = null;
  private readonly snapshotBuffers = new Map<string, BufferedSnapshot>();

  constructor(
    client: SessionStageGatewayClient,
    sessionId: string,
    identity: GatewayIdentity | null = null,
  ) {
    this.client = client;
    this.sessionId = sessionId;
    this.identity = identity;
    this.scopeKey = gatewayIdentityKey(identity);
    this.state = createInitialSessionState(identity, sessionId);
  }

  getState(): SessionStageState {
    return this.state;
  }

  subscribe(listener: (state: SessionStageState) => void): () => void {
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
    this.snapshotGeneration += 1;
    this.snapshotBuffers.clear();
    this.detachSubscription();
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: this.state.revision > 0,
      loadingOlder: false,
      errorCode: null,
    });
  }

  revoke(): void {
    if (this.state.phase === 'disposed') return;
    this.generation += 1;
    this.snapshotGeneration += 1;
    this.resyncPromise = null;
    this.snapshotBuffers.clear();
    this.detachSubscription();
    this.setState({
      ...this.state,
      phase: 'revoked',
      items: Object.freeze([]),
      cursor: null,
      olderPageToken: null,
      loadingOlder: false,
      errorCode: 'authorization_revoked',
      historyErrorCode: null,
      cached: false,
      revision: this.state.revision + 1,
    });
  }

  block(reason: string): void {
    if (this.state.phase === 'disposed') return;
    const errorCode = blockingSessionErrorCode(reason);
    if (!errorCode) return;
    this.generation += 1;
    this.snapshotGeneration += 1;
    this.resyncPromise = null;
    this.snapshotBuffers.clear();
    this.detachSubscription();
    this.setState({
      ...this.state,
      phase: 'error',
      items: Object.freeze([]),
      cursor: null,
      olderPageToken: null,
      loadingOlder: false,
      errorCode,
      historyErrorCode: null,
      cached: false,
      revision: this.state.revision + 1,
    });
  }

  async dispose(): Promise<void> {
    if (this.state.phase === 'disposed') return;
    this.generation += 1;
    this.snapshotGeneration += 1;
    this.snapshotBuffers.clear();
    await this.closeSubscription();
    this.setState({ ...this.state, phase: 'disposed' });
    this.listeners.clear();
  }

  async loadOlder(): Promise<void> {
    if (
      this.state.phase === 'disposed' ||
      this.state.phase === 'revoked' ||
      (this.state.phase !== 'ready' && this.state.phase !== 'empty') ||
      this.state.cached ||
      this.state.loadingOlder ||
      !this.state.olderPageToken ||
      this.state.items.length >= MAX_SESSION_ITEMS
    ) {
      return;
    }
    const generation = this.generation;
    const snapshotGeneration = this.snapshotGeneration;
    const pageToken = this.state.olderPageToken;
    this.setState({
      ...this.state,
      loadingOlder: true,
      historyErrorCode: null,
    });
    let raw: unknown;
    try {
      raw = await this.client.loadOlder({ sessionId: this.sessionId, pageToken });
    } catch {
      if (generation !== this.generation || this.isDisposed()) return;
      this.setState({
        ...this.state,
        loadingOlder: false,
        historyErrorCode: 'history_failed',
      });
      return;
    }
    if (
      generation !== this.generation ||
      snapshotGeneration !== this.snapshotGeneration ||
      this.isDisposed()
    ) {
      return;
    }
    const page = parseSessionHistoryPage(raw, this.sessionId);
    if (!page) {
      this.setState({
        ...this.state,
        loadingOlder: false,
        historyErrorCode: 'history_failed',
      });
      return;
    }
    const applied = prependHistoryPage(this.state, page);
    if (applied.errorCode) {
      this.setState({
        ...this.state,
        loadingOlder: false,
        historyErrorCode: applied.errorCode,
      });
      return;
    }
    this.setState(applied.state);
  }

  private async load(phase: 'loading' | 'resyncing'): Promise<void> {
    const generation = ++this.generation;
    this.snapshotGeneration += 1;
    this.snapshotBuffers.clear();
    const closed = await this.closeSubscription();
    if (generation !== this.generation || this.isDisposed()) return;
    if (!closed) {
      this.setFailure('subscription_failed');
      return;
    }
    this.setState({
      ...this.state,
      phase,
      loadingOlder: false,
      errorCode: null,
      historyErrorCode: null,
      cached: this.state.revision > 0,
    });
    let raw: unknown;
    try {
      raw = await this.client.fetchSnapshot({
        sessionId: this.sessionId,
        cursor: this.state.cursor,
      });
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      this.setGatewayFailure(error);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const nextState = snapshotToState(raw, this.sessionId, this.identity);
    if (!nextState) {
      this.setFailure('malformed_snapshot');
      return;
    }
    this.setState(nextState);
    try {
      const subscription = await this.client.subscribe({
        sessionId: this.sessionId,
        cursor: nextState.cursor!,
        onEvent: (event) => this.handleEvent(generation, event),
        onDisconnect: () => this.handleDisconnect(generation),
      });
      if (generation !== this.generation || this.isDisposed()) {
        try {
          await subscription.close();
        } catch {
          // The stale subscription is already fenced.
        }
        return;
      }
      this.subscription = subscription;
      this.subscriptionId = subscription.subscriptionId ?? null;
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      const kind = classifyGatewayFailure(error);
      if (
        kind === 'permission-denied' ||
        kind === 'unsupported' ||
        kind === 'incompatible' ||
        kind === 'unknown-result'
      ) {
        this.setFailure(errorCodeForFailure(kind), true);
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

  private handleEvent(generation: number, raw: unknown): void {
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
    const event = parseSessionStreamEvent(raw);
    if (
      !event ||
      (this.subscriptionId !== null && event.subscriptionId !== this.subscriptionId)
    ) {
      this.scheduleResync('malformed_event');
      return;
    }
    if (event.event.kind === 'resync_required') {
      this.scheduleResync(resyncCode(event.event.reason));
      return;
    }
    if (event.event.kind === 'closed') {
      this.snapshotBuffers.clear();
      this.subscription = null;
      this.subscriptionId = null;
      this.setState({
        ...this.state,
        phase: 'offline',
        cached: this.state.revision > 0,
        errorCode: 'stream_closed',
      });
      return;
    }
    if (event.event.kind === 'snapshot') {
      const cursor = freezeCursor(event.event.cursor);
      const page = parseSessionSnapshotEventPage(
        event.event.page,
        this.sessionId,
        cursor,
      );
      if (!page) {
        this.snapshotBuffers.clear();
        this.scheduleResync('malformed_event');
        return;
      }
      const key = snapshotBufferKey(cursor);
      const buffered = this.snapshotBuffers.get(key);
      if (buffered) {
        if (cursor.seq <= buffered.lastCursor.seq) {
          this.snapshotBuffers.clear();
          this.scheduleResync('malformed_event');
          return;
        }
        if (cursor.seq !== buffered.lastCursor.seq + 1) {
          this.snapshotBuffers.clear();
          this.scheduleResync('event_gap');
          return;
        }
      }
      const existingIds = new Set((buffered?.items ?? []).map((item) => item.id));
      if (
        (buffered?.items.length ?? 0) + page.items.length > MAX_SESSION_ITEMS ||
        page.items.some((item) => existingIds.has(item.id))
      ) {
        this.snapshotBuffers.clear();
        this.scheduleResync('malformed_event');
        return;
      }
      const items = Object.freeze([...(buffered?.items ?? []), ...page.items]);
      if (!event.event.final) {
        if (!buffered && this.snapshotBuffers.size >= MAX_BUFFERED_SNAPSHOTS) {
          this.snapshotBuffers.clear();
          this.scheduleResync('malformed_event');
          return;
        }
        this.snapshotBuffers.set(key, { lastCursor: cursor, items });
        return;
      }
      this.snapshotBuffers.delete(key);
      const nextState = sessionSnapshotToState(
        {
          sessionId: page.sessionId,
          cursor,
          items,
          olderPageToken: page.olderPageToken,
        },
        this.identity,
      );
      this.snapshotBuffers.clear();
      this.snapshotGeneration += 1;
      this.setState({
        ...nextState,
        revision: this.state.revision + 1,
      });
      this.ackAccepted(generation, cursor);
      return;
    }
    if (this.snapshotBuffers.size > 0) {
      this.snapshotBuffers.clear();
      this.scheduleResync('malformed_event');
      return;
    }
    const delta = parseSessionDelta(event.event.delta);
    if (!delta) {
      this.scheduleResync('malformed_event');
      return;
    }
    const cursor = event.event.cursor;
    if (cursor.streamId !== this.state.cursor.streamId) {
      this.scheduleResync('event_stream_mismatch');
      return;
    }
    if (cursor.epoch !== this.state.cursor.epoch) {
      this.scheduleResync('event_epoch_mismatch');
      return;
    }
    if (cursor.seq <= this.state.cursor.seq) return;
    if (cursor.seq !== this.state.cursor.seq + 1) {
      this.scheduleResync('event_gap');
      return;
    }
    const applied = applySessionDelta(this.state, delta);
    if (applied.errorCode) {
      this.scheduleResync(applied.errorCode);
      return;
    }
    const frozen = freezeCursor(cursor);
    this.setState({
      ...applied.state,
      cursor: frozen,
      errorCode: null,
      cached: false,
    });
    this.ackAccepted(generation, frozen);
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
    this.snapshotBuffers.clear();
    this.subscription = null;
    this.subscriptionId = null;
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: this.state.revision > 0,
    });
  }

  private scheduleResync(code: SessionStageErrorCode): void {
    if (this.resyncPromise || this.isDisposed() || this.state.phase === 'revoked') return;
    this.snapshotBuffers.clear();
    this.setState({
      ...this.state,
      phase: 'resyncing',
      cached: this.state.revision > 0,
      errorCode: code,
      loadingOlder: false,
    });
    this.resyncPromise = this.load('resyncing').finally(() => {
      this.resyncPromise = null;
    });
  }

  private setFailure(code: SessionStageErrorCode, forceError = false): void {
    const cached = !forceError && this.state.revision > 0;
    if (forceError) {
      this.generation += 1;
      this.snapshotGeneration += 1;
      this.resyncPromise = null;
      this.snapshotBuffers.clear();
      this.detachSubscription();
    }
    this.setState({
      ...this.state,
      phase: cached ? 'offline' : 'error',
      ...(forceError
        ? {
            items: Object.freeze([]),
            cursor: null,
            olderPageToken: null,
            historyErrorCode: null,
          }
        : {}),
      cached,
      loadingOlder: false,
      errorCode: code,
      ...(forceError ? { revision: this.state.revision + 1 } : {}),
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
      this.setFailure(errorCodeForFailure(kind), true);
      return;
    }
    this.setFailure('snapshot_failed');
  }

  private ackAccepted(generation: number, cursor: StreamCursor): void {
    const subscription = this.subscription;
    if (!subscription) return;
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

  private detachSubscription(): void {
    const subscription = this.subscription;
    this.subscription = null;
    this.subscriptionId = null;
    if (!subscription) return;
    try {
      void Promise.resolve(subscription.close()).catch(() => undefined);
    } catch {
      // Invalidation already fenced the subscription.
    }
  }

  private async closeSubscription(): Promise<boolean> {
    const subscription = this.subscription;
    this.subscription = null;
    this.subscriptionId = null;
    if (!subscription) return true;
    try {
      await subscription.close();
      return true;
    } catch {
      return false;
    }
  }

  private setState(next: SessionStageState): void {
    if (this.state.phase === 'disposed') return;
    this.state = Object.freeze({
      ...next,
      identity: this.identity,
      scopeKey: this.scopeKey,
      sessionId: this.sessionId,
    });
    for (const listener of [...this.listeners]) listener(this.state);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}
