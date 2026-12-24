import type { GatewaySourceCapability } from '../connect/gatewaySource';
import {
  GatewaySourceError,
  normalizeGatewaySourceError,
} from '../connect/gatewaySourceErrors';
import { validateMobileServicesPayload } from './servicesValidation';
import {
  MobileServicesGatewayError,
  type MobileServicesGatewayClient,
  type MobileServicesGatewayErrorCode,
} from './types';

export const MOBILE_SERVICES_CAPABILITY = 'core.services' as const;
export const MOBILE_SERVICES_LIST_METHOD = 'services.list' as const;

interface RealReadyServicesTransport {
  readonly mode: 'real-ready';
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
}

export type MobileServicesCapabilityResolution =
  | {
      readonly ok: true;
      readonly capabilities: readonly GatewaySourceCapability[];
    }
  | {
      readonly ok: false;
      readonly reason: 'permission-denied' | 'unsupported' | 'incompatible' | 'unknown';
      readonly errorCode: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTransport(source: unknown): RealReadyServicesTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function'
  ) {
    throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: true });
  }
  return source as unknown as RealReadyServicesTransport;
}

function mapGatewayError(error: unknown): MobileServicesGatewayErrorCode | null {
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

export function createRealServicesGatewayClient(
  source: unknown,
): MobileServicesGatewayClient {
  const transport = parseTransport(source);
  return {
    async listServices() {
      let raw: unknown;
      try {
        raw = await transport.request(MOBILE_SERVICES_LIST_METHOD, {});
      } catch (error) {
        const mapped = mapGatewayError(error);
        if (mapped) throw new MobileServicesGatewayError(mapped);
        throw error;
      }
      const parsed = validateMobileServicesPayload(raw);
      if (!parsed) throw new MobileServicesGatewayError('invalid');
      return parsed;
    },
  };
}

export function createUnavailableServicesGatewayClient(
  code: Extract<MobileServicesGatewayErrorCode, 'permission-denied' | 'unsupported'>,
): MobileServicesGatewayClient {
  return {
    async listServices() {
      throw new MobileServicesGatewayError(code);
    },
  };
}

export function resolveMobileServicesCapability(
  capabilities: unknown,
): MobileServicesCapabilityResolution {
  if (!Array.isArray(capabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capability = capabilities.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.id === MOBILE_SERVICES_CAPABILITY,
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
      isRecord(entry) && entry.name === MOBILE_SERVICES_LIST_METHOD,
  );
  if (!method) {
    if (capability.methods.length === 0) {
      return {
        ok: false,
        reason: 'permission-denied',
        errorCode: 'services-read-not-granted',
      };
    }
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  if (method.revision !== 1 || method.safety !== 'read') {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  return { ok: true, capabilities: capabilities as readonly GatewaySourceCapability[] };
}
