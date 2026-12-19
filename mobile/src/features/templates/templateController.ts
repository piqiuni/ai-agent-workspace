import { validateMobilePromptTemplates } from './templateValidation';
import {
  INITIAL_MOBILE_TEMPLATE_STATE,
  MobileTemplateGatewayError,
  type MobileTemplateErrorCode,
  type MobileTemplateGatewayClient,
  type MobileTemplatePhase,
  type MobileTemplateState,
} from './types';

function isTemplateGatewayClient(value: unknown): value is MobileTemplateGatewayClient {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { readTemplates?: unknown }).readTemplates === 'function'
  );
}

function isGatewayError(value: unknown): value is MobileTemplateGatewayError {
  return value instanceof MobileTemplateGatewayError;
}

export class MobileTemplateController {
  private readonly client: MobileTemplateGatewayClient;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: MobileTemplateState) => void>();
  private state: MobileTemplateState = INITIAL_MOBILE_TEMPLATE_STATE;
  private generation = 0;

  constructor(client: MobileTemplateGatewayClient, now: () => number = Date.now) {
    if (!isTemplateGatewayClient(client)) throw new TypeError('invalid_template_client');
    this.client = client;
    this.now = now;
  }

  getState(): MobileTemplateState {
    return this.state;
  }

  subscribe(listener: (state: MobileTemplateState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<void> {
    if (this.isDisposed()) return;
    const generation = ++this.generation;
    const previous = this.state.templates;
    this.setState({
      phase: 'loading',
      cached: previous.length > 0,
      errorCode: null,
    });
    let raw: unknown;
    try {
      raw = await this.client.readTemplates();
    } catch (error) {
      if (generation !== this.generation || this.isDisposed()) return;
      this.applyLoadFailure(error, previous.length > 0);
      return;
    }
    if (generation !== this.generation || this.isDisposed()) return;
    const templates = validateMobilePromptTemplates(raw);
    if (!templates) {
      this.applyLoadFailure(new MobileTemplateGatewayError('invalid'), previous.length > 0);
      return;
    }
    this.setState({
      phase: templates.length === 0 ? 'empty' : 'ready',
      templates,
      cached: false,
      cachedAt: this.now(),
      errorCode: null,
    });
  }

  async refresh(): Promise<void> {
    await this.load();
  }

  selectForDraft(templateId: string): string | null {
    if (this.state.phase !== 'ready' && this.state.phase !== 'stale') return null;
    const template = this.state.templates.find((entry) => entry.id === templateId);
    return template ? template.prompt : null;
  }

  markOffline(): void {
    if (this.isDisposed()) return;
    const cached = this.state.templates.length > 0;
    this.setState({
      phase: cached ? 'stale' : 'offline',
      cached,
      errorCode: 'templates_offline',
    });
  }

  markUnsupported(): void {
    if (this.isDisposed()) return;
    this.setState({
      phase: 'unsupported',
      cached: this.state.templates.length > 0,
      errorCode: 'templates_unsupported',
    });
  }

  markPermissionDenied(): void {
    if (this.isDisposed()) return;
    this.setState({
      phase: 'permission-denied',
      cached: this.state.templates.length > 0,
      errorCode: 'templates_permission_denied',
    });
  }

  async dispose(): Promise<void> {
    if (this.isDisposed()) return;
    this.generation += 1;
    this.setState({ phase: 'disposed' });
    this.listeners.clear();
  }

  private applyLoadFailure(error: unknown, cached: boolean): void {
    if (isGatewayError(error)) {
      if (error.code === 'offline') {
        this.setState({
          phase: cached ? 'stale' : 'offline',
          cached,
          errorCode: 'templates_offline',
        });
        return;
      }
      if (error.code === 'permission-denied') {
        this.setState({
          phase: 'permission-denied',
          cached,
          errorCode: 'templates_permission_denied',
        });
        return;
      }
      if (error.code === 'unsupported') {
        this.setState({
          phase: 'unsupported',
          cached,
          errorCode: 'templates_unsupported',
        });
        return;
      }
      if (error.code === 'invalid') {
        this.setUnknownLoadFailure('templates_invalid', cached);
        return;
      }
      this.setUnknownLoadFailure('templates_unknown', cached);
      return;
    }
    this.setUnknownLoadFailure('templates_unavailable', cached);
  }

  private setUnknownLoadFailure(
    errorCode: Extract<
      MobileTemplateErrorCode,
      'templates_invalid' | 'templates_unknown' | 'templates_unavailable'
    >,
    cached: boolean,
  ): void {
    const phase: MobileTemplatePhase = cached ? 'stale' : 'error';
    this.setState({ phase, cached, errorCode });
  }

  private setState(patch: Partial<MobileTemplateState>): void {
    if (this.isDisposed()) return;
    const next: MobileTemplateState = Object.freeze({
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

export function isReadOnlyTemplateClient(value: unknown): value is MobileTemplateGatewayClient {
  return isTemplateGatewayClient(value);
}
