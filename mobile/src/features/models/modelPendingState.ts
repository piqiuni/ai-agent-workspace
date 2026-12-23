import { createMobileOperationUuid } from '../../shared/mobileOperationIds';
import { splitModelText } from './modelChunks';
import type {
  MobileModelPendingOperation,
  ModelPromptChunk,
} from './types';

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
