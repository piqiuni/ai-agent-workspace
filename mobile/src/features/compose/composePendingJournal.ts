import { bytesToHex, ComposerSha256 } from '../composer/composerSha256';
import type {
  OperationRecoveryJournal,
  RecoveryJournalEntry,
} from '../recovery/operationJournal';
import type {
  ComposeCreateRequest,
  ComposeMode,
  ComposePendingRecord,
} from './types';

export const COMPOSE_OPERATION_METHOD = 'sessions.create';
// Reuse domain 'composer' (filtered strictly by method: 'sessions.create' and
// non-exclusive begin) so connectionRecovery.ts blocks reconnect replay on
// write_outcome_unknown without modifying operationJournal.ts or colliding with
// unknownWriteGuard.ts keys ('sovrel.composer.*').
const COMPOSE_DOMAIN = 'composer';
const COMPOSE_PHASE = 'dispatch';

export interface ComposePendingJournal {
  loadPending(): Promise<ComposePendingRecord | null>;
  begin(input: {
    readonly operationId: string;
    readonly request: ComposeCreateRequest;
  }): Promise<ComposePendingRecord>;
  markOutcomeUnknown(operationId: string): Promise<void>;
  settle(operationId: string): Promise<void>;
}

export function createComposePendingJournal(
  journal: OperationRecoveryJournal,
  options: { readonly now?: () => number } = {},
): ComposePendingJournal {
  const now = options.now ?? Date.now;
  return {
    async loadPending() {
      const entries = await journal.load();
      const composeEntries = entries.filter(
        (entry) =>
          entry.domain === COMPOSE_DOMAIN &&
          entry.method === COMPOSE_OPERATION_METHOD,
      );
      if (composeEntries.length === 0) return null;
      const latest = composeEntries.at(-1)!;
      return entryToPendingRecord(latest);
    },
    async begin(input) {
      const recordedAt = now();
      const targetId = targetIdForRequest(input.request);
      const fingerprint = fingerprintForRequest(input.operationId, input.request);
      const entry = await journal.begin({
        domain: COMPOSE_DOMAIN,
        operationId: input.operationId,
        method: COMPOSE_OPERATION_METHOD,
        targetId,
        fingerprint,
        phase: COMPOSE_PHASE,
        promptId: null,
        promptOperationIds: [],
        createOperationId: null,
        chatId: input.request.mode === 'assistant' ? input.request.assistantId : null,
        attemptId: null,
        recordedAt,
      });
      return entryToPendingRecord(entry);
    },
    async markOutcomeUnknown(operationId) {
      await journal.markOutcomeUnknown(operationId);
    },
    async settle(operationId) {
      await journal.settle(operationId);
    },
  };
}

function targetIdForRequest(request: ComposeCreateRequest): string | null {
  return request.mode === 'cli' ? request.workspaceId : request.assistantId;
}

function entryToPendingRecord(entry: RecoveryJournalEntry): ComposePendingRecord {
  const mode: ComposeMode = entry.chatId !== null ? 'assistant' : 'cli';
  return Object.freeze({
    operationId: entry.operationId,
    mode,
    targetId: entry.targetId,
    state: entry.state,
    resultRef: null,
    recordedAt: entry.recordedAt,
  });
}

function fingerprintForRequest(
  operationId: string,
  request: ComposeCreateRequest,
): string {
  // Hash only opaque target identifiers; never persist raw initial prompts.
  const canonical =
    request.mode === 'cli'
      ? JSON.stringify([
          COMPOSE_OPERATION_METHOD,
          operationId,
          'cli',
          request.hostId,
          request.workspaceId,
          request.provider,
          request.modelId ?? null,
          request.initialPrompt !== undefined,
        ])
      : JSON.stringify([
          COMPOSE_OPERATION_METHOD,
          operationId,
          'assistant',
          request.assistantId,
          request.endpointId ?? null,
          request.modelId ?? null,
          request.initialPrompt !== undefined,
        ]);
  return bytesToHex(
    new ComposerSha256().update(new TextEncoder().encode(canonical)).digest(),
  );
}
