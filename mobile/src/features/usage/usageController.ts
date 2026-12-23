import { projectMobileUsage } from './usageProjection';
import {
  isMobileUsageRange,
  validateMobileUsageOverview,
} from './usageValidation';
import {
  INITIAL_MOBILE_USAGE_STATE,
  MobileUsageGatewayError,
  type MobileUsageErrorCode,
  type MobileUsageGatewayClient,
  type MobileUsageOverview,
  type MobileUsagePhase,
  type MobileUsageRange,
  type MobileUsageState,
} from './types';

function isUsageGatewayClient(value: unknown): value is MobileUsageGatewayClient {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { readOverview?: unknown }).readOverview === 'function'
  );
}

function isGatewayError(value: unknown): value is MobileUsageGatewayError {
  return value instanceof MobileUsageGatewayError;
}

export class MobileUsageController {
  private readonly client: MobileUsageGatewayClient;
  private readonly listeners = new Set<(state: MobileUsageState) => void>();
  private state: MobileUsageState = INITIAL_MOBILE_USAGE_STATE;
  private generation = 0;

  constructor(client: MobileUsageGatewayClient) {
    if (!isUsageGatewayClient(client)) throw new TypeError('invalid_usage_client');
    this.client = client;
  }

  getState(): MobileUsageState {
    return this.state;
  }

  subscribe(listener: (state: MobileUsageState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(range: MobileUsageRange = this.state.range): Promise<void> {
    if (this.isDisposed()) return;
    if (!isMobileUsageRange(range)) {
      this.setState({
        phase: 'error',
        errorCode: 'usage_invalid',
        cached: this.state.overview !== null,
      });
      return;
    }
    const generation = ++this.generation;
    const previous = this.state.range === range ? this.state.overview : null;
    const previousSummary = this.state.range === range ? this.state.summary : null;
    this.setState({
      phase: 'loading',
      range,
      overview: previous,
      summary: previousSummary,
      cached: previous !== null,
      errorCode: null,
    });

    let raw: unknown;
    try {
      raw = await this.client.readOverview({ range });
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      this.applyLoadFailure(error, previous !== null);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const overview = validateMobileUsageOverview(raw);
    if (!overview || overview.range !== range) {
      this.applyLoadFailure(new MobileUsageGatewayError('invalid'), previous !== null);
      return;
    }
    const summary = projectMobileUsage(overview);
    this.setState({
      phase: summary.isEmpty ? 'empty' : 'ready',
      range,
      overview,
      summary,
      cached: false,
      errorCode: null,
    });
  }

  async refresh(): Promise<void> {
    await this.load(this.state.range);
  }

  markOffline(): void {
    if (this.isDisposed()) return;
    this.setState({
      phase: this.state.overview ? 'stale' : 'offline',
      cached: this.state.overview !== null,
      errorCode: 'usage_offline',
    });
  }

  markUnsupported(): void {
    if (this.isDisposed()) return;
    this.setState({
      phase: 'unsupported',
      cached: this.state.overview !== null,
      errorCode: 'usage_unsupported',
    });
  }

  markPermissionDenied(): void {
    if (this.isDisposed()) return;
    this.setState({
      phase: 'permission-denied',
      cached: this.state.overview !== null,
      errorCode: 'usage_permission_denied',
    });
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.setState({ phase: 'disposed' });
    this.listeners.clear();
  }

  private applyLoadFailure(error: unknown, hasCachedOverview: boolean): void {
    if (isGatewayError(error)) {
      if (error.code === 'offline') {
        this.setState({
          phase: hasCachedOverview ? 'stale' : 'offline',
          cached: hasCachedOverview,
          errorCode: 'usage_offline',
        });
        return;
      }
      if (error.code === 'permission-denied') {
        this.setState({
          phase: 'permission-denied',
          cached: hasCachedOverview,
          errorCode: 'usage_permission_denied',
        });
        return;
      }
      if (error.code === 'unsupported') {
        this.setState({
          phase: 'unsupported',
          cached: hasCachedOverview,
          errorCode: 'usage_unsupported',
        });
        return;
      }
      if (error.code === 'revoked') {
        this.setState({
          phase: 'revoked',
          cached: hasCachedOverview,
          errorCode: 'usage_revoked',
        });
        return;
      }
      if (error.code === 'auth-rejected') {
        this.setState({
          phase: 'auth-rejected',
          cached: hasCachedOverview,
          errorCode: 'usage_auth_rejected',
        });
        return;
      }
      if (error.code === 'incompatible') {
        this.setState({
          phase: 'incompatible',
          cached: hasCachedOverview,
          errorCode: 'usage_incompatible',
        });
        return;
      }
      if (error.code === 'timeout') {
        this.setState({
          phase: 'timeout',
          cached: hasCachedOverview,
          errorCode: 'usage_timeout',
        });
        return;
      }
      if (error.code === 'invalid') {
        this.setUnknownLoadFailure('usage_invalid', hasCachedOverview);
        return;
      }
      this.setUnknownLoadFailure('usage_unknown', hasCachedOverview);
      return;
    }
    this.setUnknownLoadFailure('usage_unavailable', hasCachedOverview);
  }

  private setUnknownLoadFailure(
    errorCode: Extract<
      MobileUsageErrorCode,
      'usage_invalid' | 'usage_unknown' | 'usage_unavailable'
    >,
    hasCachedOverview: boolean,
  ): void {
    const phase: MobileUsagePhase = hasCachedOverview ? 'stale' : 'error';
    this.setState({
      phase,
      cached: hasCachedOverview,
      errorCode,
    });
  }

  private setState(patch: Partial<MobileUsageState>): void {
    if (this.isDisposed()) return;
    const next: MobileUsageState = Object.freeze({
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

export function isReadOnlyMobileUsageClient(value: unknown): value is MobileUsageGatewayClient {
  return isUsageGatewayClient(value);
}

export function usageOverviewFromClient(
  client: MobileUsageGatewayClient,
  range: MobileUsageRange,
): Promise<unknown> {
  return client.readOverview({ range });
}

export function isMobileUsageOverview(value: unknown): value is MobileUsageOverview {
  return validateMobileUsageOverview(value) !== null;
}
