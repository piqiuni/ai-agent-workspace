export const MOBILE_TEMPLATE_PROVIDERS = ['any', 'codex', 'claude', 'agy'] as const;
export type MobileTemplateProvider = (typeof MOBILE_TEMPLATE_PROVIDERS)[number];
export type MobileTemplateProviderFilter = Exclude<MobileTemplateProvider, 'any'>;

/**
 * Sanitized, public prompt template projection. Raw plugin manifests,
 * installation paths, owner configuration, and binary payloads are excluded.
 */
export interface MobilePromptTemplate {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly category: string | null;
  readonly prompt: string;
  readonly targetProvider: MobileTemplateProvider;
}

export interface MobileTemplatesListPayload {
  readonly templates: readonly MobilePromptTemplate[];
  readonly truncated: boolean;
}

export type MobileTemplateGatewayErrorCode =
  | 'permission-denied'
  | 'unsupported'
  | 'offline'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'timeout'
  | 'invalid'
  | 'unknown';

export class MobileTemplateGatewayError extends Error {
  readonly code: MobileTemplateGatewayErrorCode;

  constructor(code: MobileTemplateGatewayErrorCode) {
    super(code);
    this.name = 'MobileTemplateGatewayError';
    this.code = code;
  }
}

/**
 * Read-only by construction. Template selection returns text for a local
 * Composer draft and never exposes a send, install, or apply method.
 */
export interface MobileTemplateGatewayClient {
  readTemplates(): Promise<unknown>;
}

export type MobileTemplatePhase =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'empty'
  | 'stale'
  | 'offline'
  | 'error'
  | 'permission-denied'
  | 'unsupported'
  | 'revoked'
  | 'auth-rejected'
  | 'incompatible'
  | 'timeout'
  | 'disposed';

export type MobileTemplateErrorCode =
  | 'templates_invalid'
  | 'templates_unavailable'
  | 'templates_unknown'
  | 'templates_offline'
  | 'templates_permission_denied'
  | 'templates_unsupported'
  | 'templates_revoked'
  | 'templates_auth_rejected'
  | 'templates_incompatible'
  | 'templates_timeout';

export interface MobileTemplateState {
  readonly phase: MobileTemplatePhase;
  readonly templates: readonly MobilePromptTemplate[];
  readonly truncated: boolean;
  readonly cached: boolean;
  readonly cachedAt: number | null;
  readonly errorCode: MobileTemplateErrorCode | null;
  readonly revision: number;
}

export interface MobileTemplateFilter {
  readonly query?: string;
  readonly category?: string | null;
  readonly provider?: MobileTemplateProviderFilter | null;
}

export const INITIAL_MOBILE_TEMPLATE_STATE: MobileTemplateState = Object.freeze({
  phase: 'idle',
  templates: Object.freeze([]),
  truncated: false,
  cached: false,
  cachedAt: null,
  errorCode: null,
  revision: 0,
});
