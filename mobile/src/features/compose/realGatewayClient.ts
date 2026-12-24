import {
  GatewaySourceError,
  normalizeGatewaySourceError,
} from '../connect/gatewaySourceErrors';
import {
  parseComposeResultRef,
  validateComposeTargetsPayload,
} from './composeValidation';
import {
  ComposeGatewayError,
  type ComposeCreateReceipt,
  type ComposeGatewayClient,
  type ComposeGatewayErrorCode,
  type ComposeOperationStatusResult,
  type ComposeWriteAccess,
} from './types';

export const MOBILE_COMPOSE_CAPABILITY = 'core.compose' as const;
export const MOBILE_COMPOSE_TARGETS_METHOD = 'compose.targets' as const;
export const MOBILE_COMPOSE_CREATE_METHOD = 'sessions.create' as const;
export const MOBILE_OPERATIONS_STATUS_METHOD = 'operations.status' as const;

interface RealReadyComposeTransport {
  readonly mode: 'real-ready';
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
}

export type ComposeCapabilityResolution =
  | {
      readonly ok: true;
      readonly writeAccess: ComposeWriteAccess;
    }
  | {
      readonly ok: false;
      readonly reason: 'permission-denied' | 'unsupported' | 'incompatible' | 'unknown';
      readonly errorCode: string;
    };

const OPERATION_STATES = new Set<ComposeOperationStatusResult['state']>([
  'not_seen',
  'in_progress',
  'accepted',
  'completed',
  'rejected',
  'outcome_unknown',
  'expired',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTransport(source: unknown): RealReadyComposeTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function'
  ) {
    throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: true });
  }
  return source as unknown as RealReadyComposeTransport;
}

export function resolveMobileComposeCapability(
  capabilities: unknown,
): ComposeCapabilityResolution {
  if (!Array.isArray(capabilities)) {
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-capability' };
  }
  const capability = capabilities.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.id === MOBILE_COMPOSE_CAPABILITY,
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
  const readMethod = capability.methods.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.name === MOBILE_COMPOSE_TARGETS_METHOD,
  );
  const createMethod = capability.methods.find(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) && entry.name === MOBILE_COMPOSE_CREATE_METHOD,
  );
  if (!readMethod) {
    if (capability.methods.length === 0 || createMethod !== undefined) {
      return {
        ok: false,
        reason: 'permission-denied',
        errorCode: 'sessions-read-not-granted',
      };
    }
    return { ok: false, reason: 'unsupported', errorCode: 'unsupported-method' };
  }
  if (readMethod.revision !== 1 || readMethod.safety !== 'read') {
    return { ok: false, reason: 'incompatible', errorCode: 'incompatible' };
  }
  let writeAccess: ComposeWriteAccess;
  if (!createMethod) {
    writeAccess = Object.freeze({ canCreate: false, reason: 'permission-denied' });
  } else if (createMethod.revision !== 1 || createMethod.safety !== 'operation') {
    writeAccess = Object.freeze({ canCreate: false, reason: 'incompatible' });
  } else {
    writeAccess = Object.freeze({ canCreate: true, reason: 'ready' });
  }
  return { ok: true, writeAccess };
}

function mapGatewayError(error: unknown): ComposeGatewayErrorCode {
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
    case 'conflict':
      return 'conflict';
    case 'unknown':
      return 'unknown';
    default:
      return 'error';
  }
}

function safeReceiptErrorCode(raw: Record<string, unknown>): string | null {
  if (!isRecord(raw.error) || typeof raw.error.code !== 'string') return null;
  return /^[a-z][a-z0-9_]{0,63}$/.test(raw.error.code) ? raw.error.code : null;
}

function parseCreateReceipt(raw: unknown, operationId: string): ComposeCreateReceipt {
  if (!isRecord(raw)) {
    return { state: 'outcome_unknown', errorCode: 'receipt_invalid' };
  }
  if (raw.operationId !== operationId || raw.fingerprintMatched === false) {
    return { state: 'outcome_unknown', errorCode: 'receipt_mismatch' };
  }
  const resultRef = raw.resultRef === undefined ? undefined : parseComposeResultRef(raw.resultRef);
  if (raw.state === 'completed' || raw.state === 'accepted') {
    if (!resultRef) {
      return { state: 'outcome_unknown', errorCode: 'receipt_missing_ref' };
    }
    return { state: raw.state, resultRef };
  }
  if (raw.state === 'rejected') {
    return { state: 'rejected', errorCode: safeReceiptErrorCode(raw) };
  }
  return {
    state: 'outcome_unknown',
    ...(resultRef ? { resultRef } : {}),
    errorCode: safeReceiptErrorCode(raw),
  };
}

function parseOperationStatus(
  raw: unknown,
  operationId: string,
): ComposeOperationStatusResult {
  if (!isRecord(raw) || raw.operationId !== operationId) {
    return { operationId, state: 'unavailable', errorCode: 'status_invalid' };
  }
  const state = raw.state;
  if (typeof state !== 'string' || !OPERATION_STATES.has(state as ComposeOperationStatusResult['state'])) {
    return { operationId, state: 'unavailable', errorCode: 'status_invalid' };
  }
  const resultRef =
    raw.resultRef === undefined || raw.resultRef === null
      ? null
      : parseComposeResultRef(raw.resultRef);
  if (
    raw.resultRef !== undefined &&
    raw.resultRef !== null &&
    !resultRef
  ) {
    return { operationId, state: 'unavailable', errorCode: 'status_invalid_ref' };
  }
  return {
    operationId,
    state: state as ComposeOperationStatusResult['state'],
    resultRef,
    errorCode: safeReceiptErrorCode(raw),
  };
}

export function createRealComposeGatewayClient(
  source: unknown,
  writeAccess: ComposeWriteAccess,
): ComposeGatewayClient {
  const transport = parseTransport(source);
  return {
    writeAccess: Object.freeze({ ...writeAccess }),
    async readTargets() {
      let raw: unknown;
      try {
        raw = await transport.request(MOBILE_COMPOSE_TARGETS_METHOD, {});
      } catch (error) {
        throw new ComposeGatewayError(mapGatewayError(error));
      }
      const parsed = validateComposeTargetsPayload(raw);
      if (!parsed) throw new ComposeGatewayError('invalid');
      return parsed;
    },
    async createSession(input) {
      if (!writeAccess.canCreate) {
        throw new ComposeGatewayError(
          writeAccess.reason === 'incompatible'
            ? 'incompatible'
            : writeAccess.reason === 'unsupported'
              ? 'unsupported'
              : 'permission-denied',
        );
      }
      let raw: unknown;
      try {
        raw = await transport.request(
          MOBILE_COMPOSE_CREATE_METHOD,
          input.request as unknown as Record<string, unknown>,
          { operationId: input.operationId },
        );
      } catch (error) {
        const normalized =
          error instanceof GatewaySourceError
            ? error
            : normalizeGatewaySourceError(error);
        if (
          normalized.code === 'permission-denied' ||
          normalized.code === 'invalid-params' ||
          normalized.code === 'conflict' ||
          normalized.code === 'not-found' ||
          normalized.code === 'unsupported-capability' ||
          normalized.code === 'unsupported-method' ||
          normalized.code === 'incompatible' ||
          normalized.code === 'revoked' ||
          normalized.code === 'auth-rejected'
        ) {
          return {
            state: 'rejected',
            errorCode: normalized.protocolCode ?? normalized.code,
          };
        }
        return {
          state: 'outcome_unknown',
          errorCode: normalized.protocolCode ?? normalized.code,
        };
      }
      return parseCreateReceipt(raw, input.operationId);
    },
    async resolveOperation(input) {
      try {
        const raw = await transport.request(MOBILE_OPERATIONS_STATUS_METHOD, {
          operationId: input.operationId,
        });
        return parseOperationStatus(raw, input.operationId);
      } catch (error) {
        const mapped = mapGatewayError(error);
        return { operationId: input.operationId, state: 'unavailable', errorCode: mapped };
      }
    },
  };
}

export function createUnavailableComposeGatewayClient(
  code: Extract<ComposeGatewayErrorCode, 'permission-denied' | 'unsupported'>,
): ComposeGatewayClient {
  const writeAccess: ComposeWriteAccess = Object.freeze({
    canCreate: false,
    reason: code,
  });
  return {
    writeAccess,
    async readTargets() {
      throw new ComposeGatewayError(code);
    },
    async createSession() {
      throw new ComposeGatewayError(code);
    },
    async resolveOperation(input) {
      return { operationId: input.operationId, state: 'unavailable', errorCode: code };
    },
  };
}
