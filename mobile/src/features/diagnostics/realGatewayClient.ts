import type { GatewaySourceCapability } from '../connect/gatewaySource';
import {
  GatewaySourceError,
  normalizeGatewaySourceError,
} from '../connect/gatewaySourceErrors';
import { validateMobileDiagnosticsSnapshot } from './diagnosticsValidation';
import {
  MobileDiagnosticsGatewayError,
  type MobileDiagnosticsGatewayClient,
  type MobileDiagnosticsGatewayErrorCode,
} from './types';

export const MOBILE_DIAGNOSTICS_CAPABILITY = 'core.diagnostics' as const;
export const MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD = 'diagnostics.snapshot' as const;

interface RealReadyDiagnosticsTransport {
  readonly mode: 'real-ready';
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
}

export type MobileDiagnosticsCapabilityResolution =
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

function parseTransport(source: unknown): RealReadyDiagnosticsTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function'
  ) {
    throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: true });
  }
  return source as unknown as RealReadyDiagnosticsTransport;
}

function mapGatewayError(error: unknown): MobileDiagnosticsGatewayErrorCode | null {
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

export function createRealDiagnosticsGatewayClient(
  source: unknown,
): MobileDiagnosticsGatewayClient {
  const transport = parseTransport(source);
  return {
    async readSnapshot() {
      let raw: unknown;
      try {
        raw = await transport.request(MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD, {});
      } catch (error) {
        const mapped = mapGatewayError(error);
        if (mapped) throw new MobileDiagnosticsGatewayError(mapped);
        throw error;
      }
      const parsed = validateMobileDiagnosticsSnapshot(raw);
      if (!parsed) throw new MobileDiagnosticsGatewayError('invalid');
      return parsed;
    },
  };
}

export function createUnavailableDiagnosticsGatewayClient(
  code: Extract<MobileDiagnosticsGatewayErrorCode, 'permission-denied' | 'unsupported'>,
): MobileDiagnosticsGatewayClient {
  return {
    async readSnapshot() {
      throw new MobileDiagnosticsGatewayError(code);
    },
  };
}

export function resolveMobileDiagnosticsCapability(
  capabilities: unknown,
): MobileDiagnosticsCapabilityResolution {
  if (!Array.isArray(capabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capability = capabilities.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.id === MOBILE_DIAGNOSTICS_CAPABILITY,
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
      isRecord(entry) && entry.name === MOBILE_DIAGNOSTICS_SNAPSHOT_METHOD,
  );
  if (!method) {
    if (capability.methods.length === 0) {
      return {
        ok: false,
        reason: 'permission-denied',
        errorCode: 'diagnostics-read-not-granted',
      };
    }
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  if (method.revision !== 1 || method.safety !== 'read') {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  return { ok: true, capabilities: capabilities as readonly GatewaySourceCapability[] };
}
