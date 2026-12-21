import { validateRequest } from '@sovrel/mobile-contracts';

export const MOBILE_OPERATION_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SecureCrypto = {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (target: Uint8Array) => Uint8Array;
};

let operationUuidSource: (() => string) | null = null;

export interface MobileOperationRequest {
  readonly v: 1;
  readonly type: 'request';
  readonly requestId: string;
  readonly method: string;
  readonly operationId: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export function isMobileOperationId(value: unknown): value is string {
  return typeof value === 'string' && MOBILE_OPERATION_UUID_PATTERN.test(value);
}

export function setMobileOperationUuidSource(source: (() => string) | null): void {
  operationUuidSource = source;
}

export function createMobileOperationUuid(): string {
  if (operationUuidSource) {
    try {
      const value = operationUuidSource();
      if (!isMobileOperationId(value)) throw new Error('secure_random_uuid_invalid');
      return value.toLowerCase();
    } catch {
      // A configured native source that is unavailable must fail closed unless a secure global exists.
    }
  }

  const crypto = (globalThis as { readonly crypto?: SecureCrypto }).crypto;
  if (!crypto) throw new Error('secure_random_unavailable');

  if (typeof crypto.randomUUID === 'function') {
    const value = crypto.randomUUID();
    if (!isMobileOperationId(value)) throw new Error('secure_random_uuid_invalid');
    return value.toLowerCase();
  }
  if (typeof crypto.getRandomValues !== 'function') {
    throw new Error('secure_random_unavailable');
  }

  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isValidMobileOperationRequest(value: unknown): value is MobileOperationRequest {
  return (
    isPlainRecord(value) &&
    isMobileOperationId(value.requestId) &&
    isMobileOperationId(value.operationId) &&
    validateRequest(value).ok
  );
}

export function createMobileOperationRequest(
  method: string,
  params: Readonly<Record<string, unknown>>,
): MobileOperationRequest {
  const request = {
    v: 1,
    type: 'request',
    requestId: createMobileOperationUuid(),
    method,
    operationId: createMobileOperationUuid(),
    params,
  } as const;
  if (!isValidMobileOperationRequest(request)) {
    throw new Error('mobile_operation_request_invalid');
  }
  return Object.freeze({ ...request, params: Object.freeze({ ...params }) });
}

export function createMobileOperationId(): string {
  return createMobileOperationRequest('mobile.operation', {}).operationId;
}
