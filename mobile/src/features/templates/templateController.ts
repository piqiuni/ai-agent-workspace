import { validateMobilePromptTemplates } from './templateValidation';
import {
  INITIAL_MOBILE_TEMPLATE_STATE,
  MobileTemplateGatewayError,
  type MobileTemplateErrorCode,
  type MobileTemplateGatewayClient,
  type MobileTemplatePhase,
  type MobileTemplateState,
  type MobileTemplatesListPayload,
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

function parseTemplatesPayload(raw: unknown): MobileTemplatesListPayload | null {
  if (Array.isArray(raw)) {
    const templates = validateMobilePromptTemplates(raw);
    return templates ? { templates, truncated: false } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes('templates') || !keys.includes('truncated')) {
    return null;
  }
  if (typeof record.truncated !== 'boolean') return null;
  const templates = validateMobilePromptTemplates(record.templates);
  return templates ? { templates, truncated: record.truncated } : null;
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
    const parsed = parseTemplatesPayload(raw);
    if (!parsed) {
      this.applyLoadFailure(new MobileTemplateGatewayError('invalid'), previous.length > 0);
      return;
    }
    this.setState({
      phase: parsed.templates.length === 0 ? 'empty' : 'ready',
      templates: parsed.templates,
      truncated: parsed.truncated,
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
    this.setTerminalFailure('unsupported', 'templates_unsupported');
  }

  markPermissionDenied(): void {
    if (this.isDisposed()) return;
    this.setTerminalFailure('permission-denied', 'templates_permission_denied');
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
      if (error.code === 'timeout') {
        this.setState({
          phase: cached ? 'stale' : 'timeout',
          cached,
          errorCode: 'templates_timeout',
        });
        return;
      }
      if (error.code === 'permission-denied') {
        this.setTerminalFailure('permission-denied', 'templates_permission_denied');
        return;
      }
      if (error.code === 'unsupported') {
        this.setTerminalFailure('unsupported', 'templates_unsupported');
        return;
      }
      if (error.code === 'revoked') {
        this.setTerminalFailure('revoked', 'templates_revoked');
        return;
      }
      if (error.code === 'auth-rejected') {
        this.setTerminalFailure('auth-rejected', 'templates_auth_rejected');
        return;
      }
      if (error.code === 'incompatible') {
        this.setTerminalFailure('incompatible', 'templates_incompatible');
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

  private setTerminalFailure(
    phase: Extract<
      MobileTemplatePhase,
      'permission-denied' | 'unsupported' | 'revoked' | 'auth-rejected' | 'incompatible'
    >,
    errorCode: Extract<
      MobileTemplateErrorCode,
      | 'templates_permission_denied'
      | 'templates_unsupported'
      | 'templates_revoked'
      | 'templates_auth_rejected'
      | 'templates_incompatible'
    >,
  ): void {
    this.setState({
      phase,
      templates: Object.freeze([]),
      truncated: false,
      cached: false,
      cachedAt: null,
      errorCode,
    });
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
