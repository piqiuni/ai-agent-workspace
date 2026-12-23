import type { GatewaySourceCapability } from '../connect/gatewaySource';
import {
  GatewaySourceError,
  normalizeGatewaySourceError,
} from '../connect/gatewaySourceErrors';
import {
  MobileUsageGatewayError,
  type MobileUsageGatewayClient,
  type MobileUsageGatewayErrorCode,
} from './types';

export const MOBILE_USAGE_CAPABILITY = 'core.usage' as const;
export const MOBILE_USAGE_READ_METHOD = 'usage.overview' as const;

interface RealReadyUsageTransport {
  readonly mode: 'real-ready';
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
}

export type MobileUsageCapabilityFailureReason =
  | 'permission-denied'
  | 'unsupported'
  | 'incompatible'
  | 'unknown';

export type MobileUsageCapabilityResolution =
  | {
      readonly ok: true;
      readonly capabilities: readonly GatewaySourceCapability[];
    }
  | {
      readonly ok: false;
      readonly reason: MobileUsageCapabilityFailureReason;
      readonly errorCode: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTransport(source: unknown): RealReadyUsageTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function'
  ) {
    throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: true });
  }
  return source as unknown as RealReadyUsageTransport;
}

function mapGatewayError(error: unknown): MobileUsageGatewayErrorCode | null {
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

export function createRealUsageGatewayClient(source: unknown): MobileUsageGatewayClient {
  const transport = parseTransport(source);
  return {
    async readOverview({ range }) {
      let raw: unknown;
      try {
        raw = await transport.request(MOBILE_USAGE_READ_METHOD, { range });
      } catch (error) {
        const mapped = mapGatewayError(error);
        if (mapped) throw new MobileUsageGatewayError(mapped);
        throw error;
      }
      return raw;
    },
  };
}

export function createUnavailableUsageGatewayClient(
  code: Extract<MobileUsageGatewayErrorCode, 'permission-denied' | 'unsupported'>,
): MobileUsageGatewayClient {
  return {
    async readOverview() {
      throw new MobileUsageGatewayError(code);
    },
  };
}

export function resolveMobileUsageCapability(
  capabilities: unknown,
): MobileUsageCapabilityResolution {
  if (!Array.isArray(capabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capability = capabilities.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.id === MOBILE_USAGE_CAPABILITY,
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
      isRecord(entry) && entry.name === MOBILE_USAGE_READ_METHOD,
  );
  if (!method) {
    if (capability.methods.length === 0) {
      return { ok: false, reason: 'permission-denied', errorCode: 'usage-read-not-granted' };
    }
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  if (method.revision !== 1 || method.safety !== 'read') {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  return { ok: true, capabilities: capabilities as readonly GatewaySourceCapability[] };
}
