import { validateMobileDiagnosticsSnapshot } from './diagnosticsValidation';
import {
  INITIAL_MOBILE_DIAGNOSTICS_STATE,
  MobileDiagnosticsGatewayError,
  type MobileDiagnosticsErrorCode,
  type MobileDiagnosticsGatewayClient,
  type MobileDiagnosticsPhase,
  type MobileDiagnosticsState,
} from './types';

function isDiagnosticsClient(value: unknown): value is MobileDiagnosticsGatewayClient {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { readSnapshot?: unknown }).readSnapshot === 'function'
  );
}

export class MobileDiagnosticsController {
  private readonly client: MobileDiagnosticsGatewayClient;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: MobileDiagnosticsState) => void>();
  private state: MobileDiagnosticsState = INITIAL_MOBILE_DIAGNOSTICS_STATE;
  private generation = 0;

  constructor(client: MobileDiagnosticsGatewayClient, now: () => number = Date.now) {
    if (!isDiagnosticsClient(client)) throw new TypeError('invalid_diagnostics_client');
    this.client = client;
    this.now = now;
  }

  getState(): MobileDiagnosticsState {
    return this.state;
  }

  subscribe(listener: (state: MobileDiagnosticsState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isDisposed()) return;
    const generation = ++this.generation;
    const cached = this.state.snapshot !== null;
    this.setState({ phase: 'loading', cached, errorCode: null });
    let raw: unknown;
    try {
      raw = await this.client.readSnapshot();
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      this.applyFailure(error, cached);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const parsed = validateMobileDiagnosticsSnapshot(raw);
    if (!parsed) {
      this.applyFailure(new MobileDiagnosticsGatewayError('invalid'), cached);
      return;
    }
    this.setState({
      phase: 'ready',
      snapshot: parsed,
      cached: false,
      cachedAt: this.now(),
      errorCode: null,
    });
  }

  async refresh(): Promise<void> {
    await this.load();
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.setState({ phase: 'disposed' });
    this.listeners.clear();
  }

  private applyFailure(error: unknown, cached: boolean): void {
    if (error instanceof MobileDiagnosticsGatewayError) {
      switch (error.code) {
        case 'offline':
          this.setState({
            phase: cached ? 'stale' : 'offline',
            cached,
            errorCode: 'diagnostics_offline',
          });
          return;
        case 'timeout':
          this.setState({
            phase: cached ? 'stale' : 'timeout',
            cached,
            errorCode: 'diagnostics_timeout',
          });
          return;
        case 'permission-denied':
          this.setTerminal('permission-denied', 'diagnostics_permission_denied');
          return;
        case 'unsupported':
          this.setTerminal('unsupported', 'diagnostics_unsupported');
          return;
        case 'revoked':
          this.setTerminal('revoked', 'diagnostics_revoked');
          return;
        case 'auth-rejected':
          this.setTerminal('auth-rejected', 'diagnostics_auth_rejected');
          return;
        case 'incompatible':
          this.setTerminal('incompatible', 'diagnostics_incompatible');
          return;
        case 'invalid':
          this.setState({
            phase: cached ? 'stale' : 'error',
            cached,
            errorCode: 'diagnostics_invalid',
          });
          return;
        case 'unknown':
          this.setState({
            phase: cached ? 'stale' : 'error',
            cached,
            errorCode: 'diagnostics_unknown',
          });
          return;
      }
    }
    this.setState({
      phase: cached ? 'stale' : 'error',
      cached,
      errorCode: 'diagnostics_unavailable',
    });
  }

  private setTerminal(
    phase: Extract<
      MobileDiagnosticsPhase,
      'permission-denied' | 'unsupported' | 'revoked' | 'auth-rejected' | 'incompatible'
    >,
    errorCode: Extract<
      MobileDiagnosticsErrorCode,
      | 'diagnostics_permission_denied'
      | 'diagnostics_unsupported'
      | 'diagnostics_revoked'
      | 'diagnostics_auth_rejected'
      | 'diagnostics_incompatible'
    >,
  ): void {
    this.setState({
      phase,
      snapshot: null,
      cached: false,
      cachedAt: null,
      errorCode,
    });
  }

  private setState(patch: Partial<MobileDiagnosticsState>): void {
    if (this.isDisposed()) return;
    const next: MobileDiagnosticsState = Object.freeze({
      ...this.state,
      ...patch,
      revision: this.state.revision + 1,
    });
    this.state = next;
    for (const listener of [...this.listeners]) listener(next);
  }

  private isDisposed(): boolean {
    return this.state.phase === 'disposed';
  }
}
