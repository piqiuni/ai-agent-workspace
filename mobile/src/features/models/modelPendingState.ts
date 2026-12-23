import { createMobileOperationUuid } from '../../shared/mobileOperationIds';
import { queryRecoveryOperationStatus } from '../recovery/operationStatus';
import { splitModelText } from './modelChunks';
import type {
  MobileModelAttemptState,
  MobileModelGatewayClient,
  MobileModelPendingOperation,
  ModelCursor,
  ModelOperationResolution,
  ModelPromptChunk,
} from './types';

export function activeAttempt(state: MobileModelAttemptState): boolean {
  return state === 'queued' || state === 'in_flight';
}

export function nextCursor(cursor: ModelCursor, sequence: number): ModelCursor {
  return Object.freeze({ epoch: cursor.epoch, sequence });
}

export function operationSucceeded(resolution: ModelOperationResolution): boolean {
  return resolution.state === 'accepted' || resolution.state === 'completed';
}

export function journalBeginFailure(error: unknown): {
  readonly errorCode:
    | 'model_operation_in_progress'
    | 'model_operation_outcome_unknown'
    | 'model_operation_journal_unavailable';
  readonly healthy: boolean;
} {
  if (error instanceof Error && error.message === 'recovery_journal_conflict') {
    return { errorCode: 'model_operation_in_progress', healthy: true };
  }
  if (error instanceof Error && error.message === 'recovery_journal_superseded') {
    return { errorCode: 'model_operation_outcome_unknown', healthy: true };
  }
  return { errorCode: 'model_operation_journal_unavailable', healthy: false };
}

export async function resolveModelOperationStatus(
  client: MobileModelGatewayClient,
  operationId: string,
  signal: AbortSignal,
  timeoutMs = 5_000,
): Promise<ModelOperationResolution> {
  const lookup = await queryRecoveryOperationStatus(client, operationId, timeoutMs, signal);
  if (lookup.state === 'unavailable') {
    return {
      operationId,
      state: 'outcome_unknown',
      resultRef: null,
      errorCode: lookup.errorCode,
    };
  }
  return {
    operationId,
    state: lookup.state,
    resultRef: lookup.resultRef ?? null,
    errorCode: lookup.errorCode,
  };
}

export function createPendingOperation(
  operationId: string,
  content: string,
  chatId: string | null,
): MobileModelPendingOperation {
  return Object.freeze({
    operationId,
    phase: 'prompt',
    promptId: createMobileOperationUuid(),
    promptChunks: promptChunks(content),
    createOperationId: chatId ? null : createMobileOperationUuid(),
    chatId,
    attemptId: null,
  });
}

export function sleepWithSignal(
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('model_poll_aborted'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new Error('model_poll_aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function promptChunks(content: string): readonly ModelPromptChunk[] {
  const chunks = splitModelText(content);
  return Object.freeze(
    chunks.map((text, index) =>
      Object.freeze({
        operationId: createMobileOperationUuid(),
        index,
        totalChunks: chunks.length,
        content: text,
      }),
    ),
  );
}
