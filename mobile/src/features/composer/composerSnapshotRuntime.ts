import { validateComposerSnapshot } from './composerValidation';
import type {
  ComposerConnectionState,
  ComposerGatewayClient,
  ComposerPhase,
  ComposerSnapshot,
  ComposerState,
} from './types';

export type ComposerSnapshotLoadOutcome = 'loaded' | 'failed' | 'stale';

export interface ComposerSnapshotHost {
  readonly client: ComposerGatewayClient;
  readonly sessionId: string;
  getState(): ComposerState;
  setState(next: ComposerState): void;
  getConnection(): ComposerConnectionState;
  isDisposed(): boolean;
  hasPendingOperation(): boolean;
  phaseForConnection(): ComposerPhase;
}

export class ComposerSnapshotRuntime {
  private readonly host: ComposerSnapshotHost;
  private loadSequence = 0;
  private fenceEpoch = 0;
  private refreshSequence = 0;
  private readonly activeRefreshes = new Set<number>();
  private recoveryPromise: Promise<boolean> | null = null;

  constructor(host: ComposerSnapshotHost) {
    this.host = host;
  }

  fence(): void {
    this.fenceEpoch += 1;
  }

  connectionChanged(): void {
    this.fenceEpoch += 1;
    this.recoveryPromise = null;
    this.activeRefreshes.clear();
    this.setRefreshing(false);
  }

  async load(): Promise<ComposerSnapshotLoadOutcome> {
    const requestId = ++this.loadSequence;
    const epoch = this.fenceEpoch;
    const connection = this.host.getConnection();
    let raw: unknown;
    try {
      raw = await this.host.client.loadSnapshot(this.host.sessionId);
    } catch {
      return this.failLoad(requestId, epoch, connection);
    }
    if (!this.isCurrent(requestId, epoch, connection)) return 'stale';
    const snapshot = validateComposerSnapshot(raw);
    if (!snapshot || snapshot.sessionId !== this.host.sessionId) {
      return this.failLoad(requestId, epoch, connection);
    }
    this.applySnapshot(snapshot);
    return 'loaded';
  }

  async refresh(): Promise<boolean> {
    if (this.host.isDisposed() || this.host.getConnection() !== 'ready') return false;
    const refreshId = ++this.refreshSequence;
    this.activeRefreshes.add(refreshId);
    this.setRefreshing(true);
    const outcome = await this.load();
    let loaded = false;
    if (
      !this.host.isDisposed() &&
      outcome === 'loaded' &&
      this.host.getConnection() === 'ready'
    ) {
      const state = this.host.getState();
      const resetInterrupt =
        state.operation.kind === 'interrupt' &&
        state.operation.state === 'accepted' &&
        state.snapshot?.sessionState !== 'running';
      this.host.setState({
        ...state,
        phase: this.host.phaseForConnection(),
        operation: resetInterrupt
          ? { kind: null, operationId: null, state: 'idle', errorCode: null }
          : state.operation,
        errorCode:
          state.errorCode === 'offline_no_queue' ||
          state.errorCode === 'snapshot_invalid' ||
          state.errorCode === 'session_unavailable'
            ? null
            : state.errorCode,
      });
      loaded = true;
    }
    this.activeRefreshes.delete(refreshId);
    if (!this.host.isDisposed()) this.setRefreshing(this.activeRefreshes.size > 0);
    return loaded;
  }

  requestRefresh(): Promise<boolean> {
    if (
      this.host.isDisposed() ||
      this.host.getConnection() !== 'ready' ||
      this.host.getState().refreshing
    ) {
      return Promise.resolve(false);
    }
    return this.refresh();
  }

  recover(): Promise<boolean> {
    if (this.recoveryPromise) return this.recoveryPromise;
    const recovery = (async (): Promise<boolean> => {
      const outcome = await this.load();
      if (this.host.isDisposed() || outcome === 'stale') return false;
      const state = this.host.getState();
      if (outcome === 'loaded' && this.host.getConnection() === 'ready') {
        this.host.setState({
          ...state,
          phase: 'ready',
          errorCode: state.unknownOperationIds.length > 0 ? state.errorCode : null,
        });
        return true;
      }
      if (outcome === 'failed' && this.host.getConnection() === 'ready') {
        this.host.setState({ ...state, phase: 'error' });
      }
      return false;
    })();
    this.recoveryPromise = recovery;
    const clear = (): void => {
      if (this.recoveryPromise === recovery) this.recoveryPromise = null;
    };
    void recovery.then(clear, clear);
    return recovery;
  }

  private isCurrent(
    requestId: number,
    epoch: number,
    connection: ComposerConnectionState,
  ): boolean {
    return (
      !this.host.isDisposed() &&
      requestId === this.loadSequence &&
      epoch === this.fenceEpoch &&
      connection === this.host.getConnection()
    );
  }

  private failLoad(
    requestId: number,
    epoch: number,
    connection: ComposerConnectionState,
  ): ComposerSnapshotLoadOutcome {
    if (!this.isCurrent(requestId, epoch, connection)) return 'stale';
    const state = this.host.getState();
    if (this.host.hasPendingOperation()) {
      this.host.setState({ ...state, errorCode: 'snapshot_invalid' });
      return 'failed';
    }
    this.host.setState({
      ...state,
      snapshot: null,
      selectedModelId: null,
      selectedPermissionId: null,
      phase: this.host.getConnection() === 'offline' ? 'offline' : 'error',
      errorCode: 'snapshot_invalid',
    });
    return 'failed';
  }

  private applySnapshot(snapshot: ComposerSnapshot): void {
    const state = this.host.getState();
    const models = snapshot.models;
    const permissions = snapshot.permissions;
    const currentModel =
      state.selectedModelId &&
      models.some((model) => model.id === state.selectedModelId && model.available)
        ? state.selectedModelId
        : snapshot.capabilities.modelSelection === 'supported' &&
            models.some((model) => model.id === snapshot.modelId && model.available)
          ? snapshot.modelId
          : null;
    const currentPermission =
      state.selectedPermissionId &&
      permissions.some((entry) => entry.id === state.selectedPermissionId)
        ? state.selectedPermissionId
        : snapshot.capabilities.permissionSelection === 'supported' &&
            permissions.some((entry) => entry.id === snapshot.permissionId)
          ? snapshot.permissionId
          : null;
    this.host.setState({
      ...state,
      snapshot,
      selectedModelId: currentModel,
      selectedPermissionId: currentPermission,
      errorCode: state.unknownOperationIds.length > 0 ? state.errorCode : null,
    });
  }

  private setRefreshing(refreshing: boolean): void {
    const state = this.host.getState();
    if (state.refreshing === refreshing) return;
    this.host.setState({ ...state, refreshing });
  }
}
