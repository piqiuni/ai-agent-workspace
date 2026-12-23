import { isMobileOperationId } from '../../shared/mobileOperationIds';

export type RecoveryLedgerState =
  | 'not_seen'
  | 'in_progress'
  | 'accepted'
  | 'completed'
  | 'rejected'
  | 'outcome_unknown'
  | 'expired'
  | 'unavailable';

export interface RecoveryOperationResolution {
  readonly operationId: string;
  readonly state: RecoveryLedgerState;
  readonly errorCode: string | null;
  readonly resultRef?: {
    readonly kind: string;
    readonly id: string;
  };
}

export interface RecoveryOperationStatusClient {
  resolveOperation?(input: {
    readonly operationId: string;
  }): Promise<{
    readonly operationId: string;
    readonly state: RecoveryLedgerState;
    readonly errorCode?: string | null;
    readonly resultRef?: {
      readonly kind: string;
      readonly id: string;
    } | null;
  }>;
}

export type RecoveryStatusDisposition =
  | 'known_success'
  | 'known_noop'
  | 'not_seen'
  | 'in_progress'
  | 'manual_required';

export interface ManualRecoveryProjection {
  readonly operationId: string;
  readonly state: 'outcome_unknown';
  readonly safeToResendSameOperationId: false;
  readonly requiresUserInitiatedNewOperation: true;
  readonly autoReplay: false;
  readonly action: 'wait' | 'check_status';
}

const LEDGER_STATES = new Set<Exclude<RecoveryLedgerState, 'unavailable'>>([
  'not_seen',
  'in_progress',
  'accepted',
  'completed',
  'rejected',
  'outcome_unknown',
  'expired',
]);

export async function queryRecoveryOperationStatus(
  client: RecoveryOperationStatusClient,
  operationId: string,
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<RecoveryOperationResolution> {
  if (!client.resolveOperation) {
    return unavailable(operationId, 'operation_status_unavailable');
  }
  if (!isMobileOperationId(operationId)) {
    return unavailable(operationId, 'operation_status_invalid');
  }
  if (signal?.aborted) {
    return unavailable(operationId, 'operation_status_aborted');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let aborted = false;
  let stopAbort = (): void => {};
  try {
    const abortPromise = new Promise<null>((resolve) => {
      if (!signal) return;
      const onAbort = (): void => {
        aborted = true;
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      stopAbort = () => signal.removeEventListener('abort', onAbort);
    });
    const response = await Promise.race([
      client.resolveOperation({ operationId }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(null);
        }, timeoutMs);
      }),
      abortPromise,
    ]);
    if (aborted || signal?.aborted) {
      return unavailable(operationId, 'operation_status_aborted');
    }
    if (!response || response.operationId !== operationId) {
      return unavailable(
        operationId,
        timedOut ? 'operation_status_timeout' : 'operation_status_invalid',
      );
    }
    if (response.state === 'unavailable') {
      return unavailable(
        operationId,
        typeof response.errorCode === 'string'
          ? response.errorCode
          : 'operation_status_unavailable',
      );
    }
    if (!LEDGER_STATES.has(response.state)) {
      return unavailable(operationId, 'operation_status_invalid');
    }
    const errorCode =
      typeof response.errorCode === 'string' &&
      /^[a-z0-9_-]{1,64}$/.test(response.errorCode)
        ? response.errorCode
        : null;
    return Object.freeze({
      operationId,
      state: response.state,
      errorCode,
      ...(response.resultRef ? { resultRef: Object.freeze({ ...response.resultRef }) } : {}),
    });
  } catch {
    return unavailable(
      operationId,
      aborted || signal?.aborted
        ? 'operation_status_aborted'
        : timedOut
          ? 'operation_status_timeout'
          : 'operation_status_unavailable',
    );
  } finally {
    if (timer) clearTimeout(timer);
    stopAbort();
  }
}

export function dispositionForRecoveryStatus(
  state: RecoveryLedgerState,
): RecoveryStatusDisposition {
  if (state === 'accepted' || state === 'completed') return 'known_success';
  if (state === 'rejected') return 'known_noop';
  if (state === 'not_seen') return 'not_seen';
  if (state === 'in_progress') return 'in_progress';
  return 'manual_required';
}

export function projectManualRecovery(
  operationId: string,
  state: RecoveryLedgerState,
): ManualRecoveryProjection {
  return Object.freeze({
    operationId,
    state: 'outcome_unknown',
    safeToResendSameOperationId: false,
    requiresUserInitiatedNewOperation: true,
    autoReplay: false,
    action: state === 'in_progress' ? 'wait' : 'check_status',
  });
}

function unavailable(
  operationId: string,
  errorCode: string,
): RecoveryOperationResolution {
  return Object.freeze({
    operationId,
    state: 'unavailable',
    errorCode,
  });
}
