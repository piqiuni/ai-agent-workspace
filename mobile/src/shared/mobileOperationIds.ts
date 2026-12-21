export const MOBILE_OPERATION_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NAMESPACED_METHOD_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const MAX_REQUEST_DEPTH = 12;
const MAX_REQUEST_STRING_LENGTH = 64_000;

type SecureCrypto = {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: (target: Uint8Array) => Uint8Array;
};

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

export function createMobileOperationUuid(): string {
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

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > MAX_REQUEST_DEPTH) return false;
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  ) {
    return true;
  }
  if (typeof value === 'string') return value.length <= MAX_REQUEST_STRING_LENGTH;
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1));
  if (!isPlainRecord(value)) return false;
  return Object.entries(value).every(
    ([key, entry]) =>
      key.length <= 128 && !/[\u0000-\u001f\u007f]/.test(key) && isJsonValue(entry, depth + 1),
  );
}

export function isValidMobileOperationRequest(value: unknown): value is MobileOperationRequest {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (
    keys.length !== 6 ||
    !keys.every((key) =>
      ['v', 'type', 'requestId', 'method', 'operationId', 'params'].includes(key),
    )
  ) {
    return false;
  }
  return (
    value.v === 1 &&
    value.type === 'request' &&
    isMobileOperationId(value.requestId) &&
    typeof value.method === 'string' &&
    value.method.length >= 3 &&
    value.method.length <= 128 &&
    NAMESPACED_METHOD_PATTERN.test(value.method) &&
    isMobileOperationId(value.operationId) &&
    isPlainRecord(value.params) &&
    isJsonValue(value.params)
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
