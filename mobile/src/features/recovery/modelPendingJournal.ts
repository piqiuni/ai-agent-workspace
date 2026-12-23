import { bytesToHex, ComposerSha256 } from '../composer/composerSha256';
import type {
  MobileModelPendingOperation,
  MobileModelPendingPhase,
} from '../models/types';
import type {
  OperationRecoveryJournal,
  OperationRecoveryPhase,
  RecoveryJournalEntry,
} from './operationJournal';

const METHOD = 'models.chat.send';
const PHASES: readonly MobileModelPendingPhase[] = [
  'prompt',
  'create_chat',
  'send',
];

export interface ModelPendingRecoveryJournal {
  loadPending(): Promise<MobileModelPendingOperation | null>;
  begin(operation: MobileModelPendingOperation): Promise<void>;
  update(operation: MobileModelPendingOperation): Promise<void>;
  markOutcomeUnknown(operationId: string): Promise<void>;
  settle(operationId: string): Promise<void>;
}

export function createModelPendingRecoveryJournal(
  journal: OperationRecoveryJournal,
  options: { readonly now?: () => number } = {},
): ModelPendingRecoveryJournal {
  const now = options.now ?? Date.now;
  const entryFor = (
    operation: MobileModelPendingOperation,
    recordedAt: number,
  ): Parameters<OperationRecoveryJournal['begin']>[0] => ({
    domain: 'model',
    operationId: operation.operationId,
    method: METHOD,
    targetId: null,
    fingerprint: fingerprintFor(operation),
    phase: operation.phase,
    promptId: operation.promptId,
    promptOperationIds: operation.promptChunks.map((chunk) => chunk.operationId),
    createOperationId: operation.createOperationId,
    chatId: operation.chatId,
    attemptId: operation.attemptId,
    recordedAt,
  });
  let recordedAt = now();
  let lastPhase: OperationRecoveryPhase | null = null;

  return {
    async loadPending() {
      const entries = await journal.load();
      const pending = entries.filter((entry) => entry.domain === 'model');
      if (pending.length > 1) {
        throw new Error('recovery_journal_conflict');
      }
      const entry = pending[0];
      if (!entry) return null;
      recordedAt = entry.recordedAt;
      lastPhase = entry.phase;
      return toPendingOperation(entry);
    },
    async begin(operation) {
      recordedAt = now();
      const started = await journal.begin(entryFor(operation, recordedAt), {
        exclusiveDomain: 'model',
      });
      if (
        started.state !== 'pending' ||
        started.operationId !== operation.operationId ||
        started.phase !== operation.phase
      ) {
        throw new Error('recovery_journal_superseded');
      }
      lastPhase = started.phase;
    },
    async update(operation) {
      const updated = await journal.update(entryFor(operation, recordedAt), {
        expectedPhase: lastPhase,
      });
      if (
        updated.state !== 'pending' ||
        updated.operationId !== operation.operationId ||
        updated.phase !== operation.phase ||
        updated.createOperationId !== operation.createOperationId ||
        updated.chatId !== operation.chatId ||
        updated.attemptId !== operation.attemptId
      ) {
        throw new Error('recovery_journal_superseded');
      }
      lastPhase = updated.phase;
    },
    async markOutcomeUnknown(operationId) {
      if (!(await journal.markOutcomeUnknown(operationId))) {
        throw new Error('recovery_journal_not_found');
      }
    },
    async settle(operationId) {
      if (!(await journal.settle(operationId))) {
        throw new Error('recovery_journal_not_found');
      }
    },
  };
}

function toPendingOperation(
  entry: RecoveryJournalEntry,
): MobileModelPendingOperation {
  const phase =
    entry.phase && PHASES.includes(entry.phase as MobileModelPendingPhase)
      ? (entry.phase as MobileModelPendingPhase)
      : 'send';
  return Object.freeze({
    operationId: entry.operationId,
    phase,
    promptId: entry.promptId ?? '',
    promptChunks: Object.freeze(
      entry.promptOperationIds.map((operationId, index) =>
        Object.freeze({
          operationId,
          index,
          totalChunks: entry.promptOperationIds.length,
          content: '',
        }),
      ),
    ),
    createOperationId: entry.createOperationId,
    chatId: entry.chatId,
    attemptId: entry.attemptId,
  });
}

function fingerprintFor(operation: MobileModelPendingOperation): string {
  const canonical = JSON.stringify([
    METHOD,
    operation.operationId,
    operation.promptId,
    operation.promptChunks.map((chunk) => [
      chunk.operationId,
      chunk.index,
      chunk.totalChunks,
    ]),
    operation.createOperationId,
  ]);
  return bytesToHex(
    new ComposerSha256().update(new TextEncoder().encode(canonical)).digest(),
  );
}
