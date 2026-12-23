import {
  areAllCapabilitiesSupported,
  projectHasContent,
  projectRunsSnapshot,
} from './projection';
import { applyRunsGatewayEvent } from './runsEvents';
import {
  INITIAL_RUNS_STATE,
  type RunsCursor,
  type RunsErrorCode,
  type RunsGatewayClient,
  type RunsGatewaySnapshot,
  type RunsGatewaySubscription,
  type RunsProjection,
  type RunsResyncReason,
  type RunsState,
} from './types';
import {
  parseRunsGatewayEvent,
  parseRunsSnapshot,
} from './validation';
import {
  gatewayIdentityKey,
  type GatewayIdentity,
} from '../work/gatewayIdentity';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function causeCode(cause: unknown): string | null {
  if (!cause || typeof cause !== 'object') return null;
  const code = (cause as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function isPermissionFailure(cause: unknown): boolean {
  const code = causeCode(cause);
  return (
    code === 'permission-denied' ||
    code === 'permission_denied' ||
    code === 'forbidden' ||
    code === 'authorization_revoked' ||
    code === 'revoked'
  );
}

function isUnsupportedFailure(cause: unknown): boolean {
  const code = causeCode(cause);
  return code === 'unsupported-capability' || code === 'unsupported-method';
}

function isUnknownFailure(cause: unknown): boolean {
  const code = causeCode(cause);
  return code === 'unknown' || code === 'operation-outcome-unknown';
}

function contentPhase(projection: RunsProjection): 'ready' | 'empty' {
  if (projectHasContent(projection)) return 'ready';
  return areAllCapabilitiesSupported(projection.capabilities) ? 'empty' : 'ready';
}

export interface RunsSnapshotSeed {
  readonly snapshot: RunsGatewaySnapshot;
  readonly cachedAt: number;
}

export interface RunsControllerOptions {
  readonly seed?: RunsSnapshotSeed;
  readonly onSnapshot?: (snapshot: RunsGatewaySnapshot) => void;
  readonly onAuthorizationCleared?: () => void;
}

export class RunsController {
  private readonly client: RunsGatewayClient;
  private readonly identity: GatewayIdentity | null;
  private readonly scopeKey: string | null;
  private readonly onSnapshot: RunsControllerOptions['onSnapshot'];
  private readonly onAuthorizationCleared: RunsControllerOptions['onAuthorizationCleared'];
  private readonly listeners = new Set<(state: RunsState) => void>();
  private state: RunsState;
  private generation = 0;
  private subscription: RunsGatewaySubscription | null = null;
  private resyncPromise: Promise<void> | null = null;

  constructor(
    client: RunsGatewayClient,
    identity: GatewayIdentity | null = null,
    options: RunsControllerOptions = {},
  ) {
    this.client = client;
    this.identity = identity;
    this.scopeKey = gatewayIdentityKey(identity);
    this.onSnapshot = options.onSnapshot;
    this.onAuthorizationCleared = options.onAuthorizationCleared;
    const projection = options.seed
      ? projectRunsSnapshot(options.seed.snapshot)
      : null;
    this.state = Object.freeze({
      ...INITIAL_RUNS_STATE,
      ...(options.seed && projection
        ? {
            phase: 'offline' as const,
            projection,
            cursor: Object.freeze({
              epoch: options.seed.snapshot.epoch,
              sequence: options.seed.snapshot.sequence,
            }),
            cached: true,
            cachedAt: options.seed.cachedAt,
          }
        : {}),
      identity,
      scopeKey: this.scopeKey,
    });
  }

  getState(): RunsState {
    return this.state;
  }

  subscribe(listener: (state: RunsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.state.phase !== 'idle' && this.state.phase !== 'offline') return;
    await this.load(this.state.projection ? 'resyncing' : 'loading');
  }

  async refresh(): Promise<void> {
    if (this.isDisposed() || this.state.phase === 'revoked') return;
    if (this.resyncPromise) {
      await this.resyncPromise;
      return;
    }
    await this.load(this.state.projection ? 'resyncing' : 'loading');
  }

  async reconnect(): Promise<void> {
    await this.refresh();
  }

  disconnect(): void {
    if (this.state.phase === 'disposed' || this.state.phase === 'revoked') return;
    this.generation += 1;
    this.resyncPromise = null;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // The connection is already fenced; closing is best effort.
      }
    }
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: this.state.projection !== null,
      cachedAt: this.state.projection?.capturedAt ?? null,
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
        // Revocation clears local data even when the stale subscription cannot close.
      }
    }
    this.resyncPromise = null;
    this.setState({
      ...this.state,
      phase: 'revoked',
      projection: null,
      cursor: null,
      cached: false,
      cachedAt: null,
      errorCode: 'permission_denied',
      revision: this.state.revision + 1,
    });
    this.clearDerivedCache();
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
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
      this.setFailure('subscription_failed');
      return;
    }
    this.setState({
      ...this.state,
      phase,
      cached: this.state.projection !== null,
      cachedAt: this.state.projection?.capturedAt ?? null,
      errorCode: null,
    });

    let rawSnapshot: unknown;
    try {
      rawSnapshot = await this.client.fetchSnapshot({ cursor: this.state.cursor });
    } catch (cause) {
      if (generation !== this.generation || this.isDisposed()) return;
      if (isPermissionFailure(cause)) {
        this.clearForPermissionFailure();
        return;
      }
      if (isUnsupportedFailure(cause)) {
        this.clearForUnsupportedFailure();
        return;
      }
      if (isUnknownFailure(cause)) {
        this.clearForUnknownFailure();
        return;
      }
      this.setFailure('snapshot_failed');
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;

    const snapshot = parseRunsSnapshot(rawSnapshot);
    if (!snapshot) {
      this.setFailure('malformed_snapshot');
      return;
    }
    const projection = projectRunsSnapshot(snapshot);
    const persistSnapshot = (): void => {
      try {
        this.onSnapshot?.(snapshot);
      } catch {
        // Cache persistence is a best-effort copy of a valid snapshot.
      }
    };
    const capabilityStates = [
      projection.capabilities.tasks,
      projection.capabilities.delegations,
      projection.capabilities.swarms,
    ];
    if (capabilityStates.every((state) => state === 'unsupported')) {
      this.clearForUnsupportedFailure();
      return;
    }
    if (!capabilityStates.some((state) => state === 'supported')) {
      this.clearDerivedCache();
      this.setState({
        ...this.state,
        phase: 'unknown',
        projection: null,
        cursor: null,
        cached: false,
        cachedAt: null,
        errorCode: 'capability_unknown',
        revision: this.state.revision + 1,
      });
      return;
    }

    const cursor: RunsCursor = Object.freeze({
      epoch: snapshot.epoch,
      sequence: snapshot.sequence,
    });
    this.setState({
      ...this.state,
      phase: contentPhase(projection),
      projection,
      cursor,
      cached: false,
      cachedAt: null,
      errorCode: null,
      revision: this.state.revision + 1,
    });

    try {
      const subscription = await this.client.subscribe({
        cursor,
        onEvent: (event) => this.handleEvent(generation, event),
        onDisconnect: (cause) => this.handleDisconnect(generation, cause),
        onResync: (reason) => this.handleResync(generation, reason),
      });
      if (generation !== this.generation || this.isDisposed()) {
        await subscription.close();
        return;
      }
      this.subscription = subscription;
      persistSnapshot();
    } catch (cause) {
      if (generation !== this.generation || this.isDisposed()) return;
      if (isPermissionFailure(cause)) {
        this.clearForPermissionFailure();
        return;
      }
      if (isUnsupportedFailure(cause)) {
        this.clearForUnsupportedFailure();
        return;
      }
      if (isUnknownFailure(cause)) {
        this.clearForUnknownFailure();
        return;
      }
      persistSnapshot();
      this.setState({
        ...this.state,
        phase: 'offline',
        cached: true,
        cachedAt: this.state.projection?.capturedAt ?? null,
        errorCode: 'subscription_failed',
      });
    }
  }

  private handleEvent(generation: number, event: unknown): void {
    const projection = this.state.projection;
    const cursor = this.state.cursor;
    if (
      generation !== this.generation ||
      this.isDisposed() ||
      !projection ||
      !cursor ||
      this.state.phase === 'offline' ||
      this.state.phase === 'resyncing'
    ) {
      return;
    }
    if (
      !isRecord(event) ||
      typeof event.epoch !== 'string' ||
      event.epoch.length === 0 ||
      typeof event.sequence !== 'number' ||
      !Number.isSafeInteger(event.sequence) ||
      event.sequence < 1
    ) {
      this.scheduleResync('event_invalid');
      return;
    }
    if (event.epoch !== cursor.epoch) {
      this.scheduleResync('event_epoch_mismatch');
      return;
    }
    if (event.sequence <= cursor.sequence) return;
    if (event.sequence !== cursor.sequence + 1) {
      this.scheduleResync('event_gap');
      return;
    }
    const parsed = parseRunsGatewayEvent(event);
    if (!parsed) {
      this.scheduleResync('event_invalid');
      return;
    }
    const next = applyRunsGatewayEvent(projection, parsed);
    if (!next) {
      this.scheduleResync('event_invalid');
      return;
    }
    this.setState({
      ...this.state,
      phase: contentPhase(next),
      projection: next,
      cursor: Object.freeze({ epoch: event.epoch, sequence: event.sequence }),
      cached: false,
      cachedAt: null,
      errorCode: null,
      revision: this.state.revision + 1,
    });
    this.ackAccepted(generation, {
      epoch: event.epoch,
      sequence: event.sequence,
    });
  }

  private handleDisconnect(generation: number, cause?: unknown): void {
    if (generation !== this.generation || this.isDisposed()) return;
    if (isPermissionFailure(cause)) {
      this.clearForPermissionFailure();
      return;
    }
    if (isUnsupportedFailure(cause)) {
      this.clearForUnsupportedFailure();
      return;
    }
    if (isUnknownFailure(cause)) {
      this.clearForUnknownFailure();
      return;
    }
    if (this.state.phase === 'offline') return;
    this.subscription = null;
    const projection = this.state.projection;
    this.setState({
      ...this.state,
      phase: 'offline',
      cached: projection !== null,
      cachedAt: projection?.capturedAt ?? null,
      errorCode: 'subscription_failed',
    });
  }

  private handleResync(generation: number, reason: RunsResyncReason): void {
    if (
      generation !== this.generation ||
      this.state.phase === 'disposed' ||
      this.state.phase === 'revoked' ||
      this.state.phase === 'offline'
    ) {
      return;
    }
    this.scheduleResync(
      reason === 'epoch_changed'
        ? 'event_epoch_mismatch'
        : reason === 'cursor_ahead' ||
            reason === 'buffer_overrun' ||
            reason === 'cursor_expired'
          ? 'event_gap'
          : 'server_resync',
    );
  }

  private scheduleResync(code: RunsErrorCode): void {
    if (this.resyncPromise || this.isDisposed() || this.state.phase === 'revoked') return;
    this.setState({
      ...this.state,
      phase: 'resyncing',
      cached: this.state.projection !== null,
      cachedAt: this.state.projection?.capturedAt ?? null,
      errorCode: code,
    });
    const pending = this.load('resyncing').finally(() => {
      if (this.resyncPromise === pending) this.resyncPromise = null;
    });
    this.resyncPromise = pending;
  }

  private setFailure(code: RunsErrorCode): void {
    if (this.state.projection) {
      this.setState({
        ...this.state,
        phase: 'stale',
        cached: true,
        cachedAt: this.state.projection.capturedAt,
        errorCode: code,
      });
      return;
    }
    this.setState({
      ...this.state,
      phase: 'error',
      cached: false,
      cachedAt: null,
      errorCode: code,
    });
  }

  private ackAccepted(generation: number, cursor: RunsCursor): void {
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

  private clearForPermissionFailure(): void {
    this.generation += 1;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // The failed authorization already fences this controller.
      }
    }
    this.setState({
      ...this.state,
      phase: 'permission-denied',
      projection: null,
      cursor: null,
      cached: false,
      cachedAt: null,
      errorCode: 'permission_denied',
      revision: this.state.revision + 1,
    });
    this.clearDerivedCache();
  }

  private clearForUnsupportedFailure(): void {
    this.generation += 1;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // The unsupported result already fences this controller.
      }
    }
    this.setState({
      ...this.state,
      phase: 'unsupported',
      projection: null,
      cursor: null,
      cached: false,
      cachedAt: null,
      errorCode: null,
      revision: this.state.revision + 1,
    });
    this.clearDerivedCache();
  }

  private clearForUnknownFailure(): void {
    this.generation += 1;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      try {
        void Promise.resolve(subscription.close()).catch(() => undefined);
      } catch {
        // The unknown source result already fences this controller.
      }
    }
    this.setState({
      ...this.state,
      phase: 'unknown',
      projection: null,
      cursor: null,
      cached: false,
      cachedAt: null,
      errorCode: 'source_unknown',
      revision: this.state.revision + 1,
    });
  }

  private clearDerivedCache(): void {
    try {
      this.onAuthorizationCleared?.();
    } catch {
      // Clearing the derived cache is best effort; memory is already fenced.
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

  private setState(next: RunsState): void {
    if (this.isDisposed()) return;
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
