import {
  GatewaySourceError,
  normalizeGatewaySourceError,
} from '../connect/gatewaySourceErrors';
import type {
  GatewaySource,
  GatewaySourceErrorCode,
  GatewaySourceRealNotReady,
} from '../connect/gatewaySource';
import {
  operationRecoveryScopeFromGatewaySource,
  operationRecoveryScopeKey,
} from '../recovery/scope';
import {
  validateInboxOperationReceipt,
  validateInboxSnapshot,
} from './inboxValidation';
import type {
  InboxGatewayClient,
  InboxOperationResolution,
  InboxReceipt,
  InboxSubmission,
} from './types';

interface RealReadyGatewayTransport {
  readonly mode: 'real-ready';
  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTransport(source: unknown): RealReadyGatewayTransport {
  if (
    !isRecord(source) ||
    source.mode !== 'real-ready' ||
    typeof source.request !== 'function'
  ) {
    throw new GatewaySourceError({ code: 'not-ready', safeToRetrySameOperation: true });
  }
  return source as unknown as RealReadyGatewayTransport;
}

export function inboxNotReadyErrorCode(source: GatewaySourceRealNotReady): GatewaySourceErrorCode {
  if (source.error) return source.error.code;
  if (source.reason === 'offline') return 'offline';
  if (source.reason === 'auth-rejected') return 'auth-rejected';
  if (source.reason === 'revoked') return 'revoked';
  if (source.reason === 'incompatible') return 'incompatible';
  if (source.reason === 'no-gateway' || source.reason === 'metadata-unavailable') {
    return 'not-ready';
  }
  return 'not-ready';
}

export function createUnavailableInboxGatewayClient(
  code: GatewaySourceErrorCode,
): InboxGatewayClient {
  const reject = async (): Promise<never> => {
    throw new GatewaySourceError({ code, safeToRetrySameOperation: false });
  };
  return {
    list: reject,
    submit: reject,
  };
}

const PRE_DISPATCH_CODES: ReadonlySet<GatewaySourceErrorCode> = new Set([
  'auth-rejected',
  'conflict',
  'incompatible',
  'invalid-params',
  'not-found',
  'not-ready',
  'offline',
  'permission-denied',
  'rate-limited',
  'busy',
  'transport-unavailable',
  'unsupported-capability',
  'unsupported-method',
]);

const PRE_DISPATCH_PROTOCOL_CODES: ReadonlySet<string> = new Set([
  'conflict',
  'forbidden',
  'invalid_params',
  'not_found',
  'operation_id_reused',
  'unsupported_capability',
]);

function rejectedReceipt(input: InboxSubmission): InboxReceipt {
  return Object.freeze({
    operationId: input.operationId,
    itemId: input.itemId,
    revision: input.expectedRevision,
    status: 'rejected',
  });
}

function unknownReceipt(input: InboxSubmission): InboxReceipt {
  return Object.freeze({
    operationId: input.operationId,
    itemId: input.itemId,
    revision: input.expectedRevision,
    status: 'outcome_unknown',
  });
}

export function createRealInboxGatewayClient(source: unknown): InboxGatewayClient {
  const transport = parseTransport(source);
  return {
    async list() {
      const snapshot = validateInboxSnapshot(await transport.request('inbox.snapshot', {}));
      if (!snapshot) {
        throw Object.assign(new Error('invalid_inbox_snapshot'), {
          code: 'inbox_unavailable',
        });
      }
      return snapshot;
    },
    async submit(input) {
      const method = input.action === 'respond' ? 'inbox.respond' : 'inbox.decide';
      const params: Record<string, unknown> =
        input.action === 'respond'
          ? {
              itemId: input.itemId,
              expectedRevision: input.expectedRevision,
              values: input.values,
            }
          : input.action === 'select'
            ? {
                itemId: input.itemId,
                expectedRevision: input.expectedRevision,
                decision: 'select',
                optionId: input.optionId,
              }
          : {
              itemId: input.itemId,
              expectedRevision: input.expectedRevision,
              decision: input.action,
            };
      try {
        const raw = await transport.request(method, params, {
          operationId: input.operationId,
        });
        return (
          validateInboxOperationReceipt(raw, {
            operationId: input.operationId,
            method,
            itemId: input.itemId,
            expectedRevision: input.expectedRevision,
          }) ?? unknownReceipt(input)
        );
      } catch (error) {
        const normalized =
          error instanceof GatewaySourceError
            ? error
            : normalizeGatewaySourceError(error);
        if (
          PRE_DISPATCH_CODES.has(normalized.code) ||
          normalized.safeToRetrySameOperation ||
          (normalized.protocolCode !== undefined &&
            PRE_DISPATCH_PROTOCOL_CODES.has(normalized.protocolCode))
        ) {
          return rejectedReceipt(input);
        }
        return unknownReceipt(input);
      }
    },
    async resolveOperation(input) {
      const raw = await transport.request('operations.status', {
        operationId: input.operationId,
      });
      const resolution = validateInboxOperationResolution(
        raw,
        input.operationId,
      );
      if (!resolution) throw new Error('invalid_inbox_operation_status');
      return resolution;
    },
  };
}

export function inboxPartitionKey(source: GatewaySource, scenarioId: string): string {
  if (source.mode === 'demo') return `demo:${scenarioId}`;
  const scope = operationRecoveryScopeFromGatewaySource(source);
  if (scope) return `real:scope:${operationRecoveryScopeKey(scope)}`;
  return 'blocked:unscoped';
}

export function inboxLegacyPartitionKey(source: GatewaySource): string | null {
  if (source.mode === 'demo') return null;
  const gatewayId = source.gateway?.id;
  const deviceId = source.deviceId;
  if (!gatewayId || !deviceId) return null;
  return `real:${gatewayId}:${deviceId}`;
}

function validateInboxOperationResolution(
  value: unknown,
  expectedOperationId: string,
): InboxOperationResolution | null {
  if (
    !isRecord(value) ||
    value.operationId !== expectedOperationId ||
    ![
      'not_seen',
      'in_progress',
      'accepted',
      'completed',
      'rejected',
      'outcome_unknown',
      'expired',
    ].includes(String(value.state))
  ) {
    return null;
  }
  const error =
    value.error && isRecord(value.error) && typeof value.error.code === 'string'
      ? value.error.code
      : null;
  return Object.freeze({
    operationId: expectedOperationId,
    state: value.state as InboxOperationResolution['state'],
    errorCode:
      error && /^[a-z0-9_-]{1,64}$/.test(error) ? error : null,
  });
}
