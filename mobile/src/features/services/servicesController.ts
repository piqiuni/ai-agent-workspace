import { validateMobileServicesPayload } from './servicesValidation';
import {
  INITIAL_MOBILE_SERVICES_STATE,
  MobileServicesGatewayError,
  type MobileServicesErrorCode,
  type MobileServicesGatewayClient,
  type MobileServicesPhase,
  type MobileServicesState,
} from './types';

function isServicesClient(value: unknown): value is MobileServicesGatewayClient {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { listServices?: unknown }).listServices === 'function'
  );
}

export class MobileServicesController {
  private readonly client: MobileServicesGatewayClient;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: MobileServicesState) => void>();
  private state: MobileServicesState = INITIAL_MOBILE_SERVICES_STATE;
  private generation = 0;

  constructor(client: MobileServicesGatewayClient, now: () => number = Date.now) {
    if (!isServicesClient(client)) throw new TypeError('invalid_services_client');
    this.client = client;
    this.now = now;
  }

  getState(): MobileServicesState {
    return this.state;
  }

  subscribe(listener: (state: MobileServicesState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isDisposed()) return;
    const generation = ++this.generation;
    const cached = this.state.services.length > 0;
    this.setState({ phase: 'loading', cached, errorCode: null });
    let raw: unknown;
    try {
      raw = await this.client.listServices();
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      this.applyFailure(error, cached);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const parsed = validateMobileServicesPayload(raw);
    if (!parsed) {
      this.applyFailure(new MobileServicesGatewayError('invalid'), cached);
      return;
    }
    this.setState({
      phase: parsed.services.length === 0 ? 'empty' : 'ready',
      services: parsed.services,
      totalCount: parsed.totalCount,
      truncated: parsed.truncated,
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
    if (error instanceof MobileServicesGatewayError) {
      switch (error.code) {
        case 'offline':
          this.setState({
            phase: cached ? 'stale' : 'offline',
            cached,
            errorCode: 'services_offline',
          });
          return;
        case 'timeout':
          this.setState({
            phase: cached ? 'stale' : 'timeout',
            cached,
            errorCode: 'services_timeout',
          });
          return;
        case 'permission-denied':
          this.setTerminal('permission-denied', 'services_permission_denied');
          return;
        case 'unsupported':
          this.setTerminal('unsupported', 'services_unsupported');
          return;
        case 'revoked':
          this.setTerminal('revoked', 'services_revoked');
          return;
        case 'auth-rejected':
          this.setTerminal('auth-rejected', 'services_auth_rejected');
          return;
        case 'incompatible':
          this.setTerminal('incompatible', 'services_incompatible');
          return;
        case 'invalid':
          this.setState({
            phase: cached ? 'stale' : 'error',
            cached,
            errorCode: 'services_invalid',
          });
          return;
        case 'unknown':
          this.setState({
            phase: cached ? 'stale' : 'error',
            cached,
            errorCode: 'services_unknown',
          });
          return;
      }
    }
    this.setState({
      phase: cached ? 'stale' : 'error',
      cached,
      errorCode: 'services_unavailable',
    });
  }

  private setTerminal(
    phase: Extract<
      MobileServicesPhase,
      'permission-denied' | 'unsupported' | 'revoked' | 'auth-rejected' | 'incompatible'
    >,
    errorCode: Extract<
      MobileServicesErrorCode,
      | 'services_permission_denied'
      | 'services_unsupported'
      | 'services_revoked'
      | 'services_auth_rejected'
      | 'services_incompatible'
    >,
  ): void {
    this.setState({
      phase,
      services: Object.freeze([]),
      totalCount: 0,
      truncated: false,
      cached: false,
      cachedAt: null,
      errorCode,
    });
  }

  private setState(patch: Partial<MobileServicesState>): void {
    if (this.isDisposed()) return;
    const next: MobileServicesState = Object.freeze({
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
