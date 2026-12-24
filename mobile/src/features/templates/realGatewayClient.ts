import type { GatewaySourceCapability } from '../connect/gatewaySource';
import {
  GatewaySourceError,
  normalizeGatewaySourceError,
} from '../connect/gatewaySourceErrors';
import { validateMobilePromptTemplates } from './templateValidation';
import {
  MobileTemplateGatewayError,
  type MobileTemplateGatewayClient,
  type MobileTemplateGatewayErrorCode,
  type MobileTemplatesListPayload,
} from './types';

export const MOBILE_TEMPLATES_CAPABILITY = 'core.templates' as const;
export const MOBILE_TEMPLATES_LIST_METHOD = 'templates.list' as const;

interface RealReadyTemplatesTransport {
  readonly mode: 'real-ready';
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
}

export type MobileTemplatesCapabilityFailureReason =
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'unknown';

export type MobileTemplatesCapabilityResolution =
  | {
      readonly ok: true;
      readonly capabilities: readonly GatewaySourceCapability[];
    }
  | {
      readonly ok: false;
      readonly reason: MobileTemplatesCapabilityFailureReason;
      readonly errorCode: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTransport(source: unknown): RealReadyTemplatesTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function'
  ) {
    throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: true });
  }
  return source as unknown as RealReadyTemplatesTransport;
}

function mapGatewayError(error: unknown): MobileTemplateGatewayErrorCode | null {
  const normalized =
    error instanceof GatewaySourceError
      ? error
      : normalizeGatewaySourceError(error);
  switch (normalized.code) {
    case 'permission-denied':
      return 'permission-denied';
    case 'unsupported-capability':
    case 'unsupported-method':
      return 'unsupported';
    case 'offline':
    case 'transport-unavailable':
      return 'offline';
    case 'revoked':
      return 'revoked';
    case 'auth-rejected':
      return 'auth-rejected';
    case 'incompatible':
      return 'incompatible';
    case 'deadline-exceeded':
      return 'timeout';
    case 'invalid-params':
      return 'invalid';
    case 'unknown':
      return 'unknown';
    default:
      return null;
  }
}

function parseTemplatesEnvelope(raw: unknown): MobileTemplatesListPayload | null {
  if (!isRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 2 || !keys.includes('templates') || !keys.includes('truncated')) {
    return null;
  }
  if (typeof raw.truncated !== 'boolean') return null;
  const templates = validateMobilePromptTemplates(raw.templates);
  if (!templates) return null;
  return Object.freeze({ templates, truncated: raw.truncated });
}

export function createRealTemplatesGatewayClient(
  source: unknown,
): MobileTemplateGatewayClient {
  const transport = parseTransport(source);
  return {
    async readTemplates() {
      let raw: unknown;
      try {
        raw = await transport.request(MOBILE_TEMPLATES_LIST_METHOD, {});
      } catch (error) {
        const mapped = mapGatewayError(error);
        if (mapped) throw new MobileTemplateGatewayError(mapped);
        throw error;
      }
      const parsed = parseTemplatesEnvelope(raw);
      if (!parsed) throw new MobileTemplateGatewayError('invalid');
      return parsed;
    },
  };
}

export function createUnavailableTemplatesGatewayClient(
  code: Extract<MobileTemplateGatewayErrorCode, 'permission-denied' | 'unsupported'>,
): MobileTemplateGatewayClient {
  return {
    async readTemplates() {
      throw new MobileTemplateGatewayError(code);
    },
  };
}

export function resolveMobileTemplatesCapability(
  capabilities: unknown,
): MobileTemplatesCapabilityResolution {
  if (!Array.isArray(capabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capability = capabilities.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.id === MOBILE_TEMPLATES_CAPABILITY,
  );
  if (!capability) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  if (capability.support === 'unknown') {
    return { ok: false, reason: 'unknown', errorCode: 'unknown-capability' };
  }
  if (capability.support !== 'supported') {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  if (capability.revision !== 1) {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  if (!Array.isArray(capability.methods)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  const method = capability.methods.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.name === MOBILE_TEMPLATES_LIST_METHOD,
  );
  if (!method) {
    if (capability.methods.length === 0) {
      return {
        ok: false,
        reason: 'permission-denied',
        errorCode: 'templates-read-not-granted',
      };
    }
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  if (method.revision !== 1 || method.safety !== 'read') {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  return { ok: true, capabilities: capabilities as readonly GatewaySourceCapability[] };
}
