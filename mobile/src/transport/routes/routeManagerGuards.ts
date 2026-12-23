import type {
  RouteHealth,
  RouteResyncSnapshot,
  RouteSession,
  RouteWriteState,
} from './types';

export function healthyRouteHealth(current: RouteHealth, now: number): RouteHealth {
  return Object.freeze({
    ...current,
    status: 'healthy',
    consecutiveFailures: 0,
    lastFailureCode: null,
    lastCheckedAt: now,
    retryAt: null,
  });
}

export function failedRouteHealth(
  current: RouteHealth,
  code: string,
  retryable: boolean,
  now: number,
  cooldownMs: number,
): RouteHealth {
  return Object.freeze({
    ...current,
    status: 'unhealthy',
    consecutiveFailures: current.consecutiveFailures + 1,
    lastFailureCode: code,
    lastCheckedAt: now,
    retryAt: retryable ? now + cooldownMs : null,
  });
}

export interface RouteTransitionLock {
  readonly id: number;
  readonly finish: () => void;
}

export interface ActiveRouteTransition {
  readonly id: number;
  readonly completion: Promise<void>;
  readonly abortController: AbortController;
}

export interface RetainedRouteSession {
  readonly session: RouteSession;
  readonly routeKey: string;
  readonly generation: number;
}

export function blockedReasonForWrites(
  writes: RouteWriteState,
): 'write_in_flight' | 'write_outcome_unknown' | null {
  if (writes.unknownOperationIds.length > 0) return 'write_outcome_unknown';
  if (writes.inFlightOperationIds.length > 0) return 'write_in_flight';
  return null;
}

export function isOperationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 160 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function validatedOperationIds(values: readonly string[]): readonly string[] {
  if (!Array.isArray(values) || values.length > 1_000) {
    throw new TypeError('invalid_operation_ids');
  }
  for (const value of values) {
    if (!isOperationId(value)) throw new TypeError('invalid_operation_id');
  }
  return Object.freeze([...values]);
}

export function validateSession(session: RouteSession): void {
  if (
    !session ||
    session.authenticated !== true ||
    session.protocolVersion !== 1 ||
    typeof session.capabilityDigest !== 'string' ||
    session.capabilityDigest.length < 16 ||
    session.capabilityDigest.length > 256
  ) {
    throw new TypeError('route_session_invalid');
  }
}

export function validateSnapshot(
  snapshot: RouteResyncSnapshot,
  expectedGeneration: number,
): RouteResyncSnapshot {
  if (
    !snapshot ||
    snapshot.authenticated !== true ||
    typeof snapshot.cursor !== 'string' ||
    snapshot.cursor.length === 0 ||
    snapshot.cursor.length > 512 ||
    /[\u0000-\u001f\u007f]/.test(snapshot.cursor) ||
    typeof snapshot.capabilityDigest !== 'string' ||
    snapshot.capabilityDigest.length < 16 ||
    snapshot.capabilityDigest.length > 256 ||
    !Number.isSafeInteger(expectedGeneration) ||
    expectedGeneration < 1
  ) {
    throw new TypeError('route_resync_invalid');
  }
  return snapshot;
}

export function failureCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9_]{1,80}$/.test(code)) return code;
  }
  return 'route_connect_failed';
}

export function closeDiagnosticCode(error: unknown): string {
  return failureCode(error) === 'route_close_timeout'
    ? 'route_close_timeout'
    : 'route_close_failed';
}

export async function withRouteTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  code: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error(code), { code }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
