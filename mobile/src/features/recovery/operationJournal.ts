import {
  createExpoSecureKeyValueStore,
  type SecureKeyValueStore,
} from '../../security/secureKeyValueStore';
import { isMobileOperationId } from '../../shared/mobileOperationIds';
import {
  decodeStrictJson,
  decodeUtf8,
  encodeJsonBytes,
} from '../cache/strictJson';
import {
  assertExactKeys,
  assertMethodName,
  assertNoRawAbsolutePath,
  assertNoSecretText,
  assertRecordId,
  isRecord,
  isSafeTimestamp,
} from '../cache/validation';
import {
  operationRecoveryScopeKey,
  type OperationRecoveryScope,
} from './scope';

const JOURNAL_SCHEMA = 'sovrel-mobile-operation-journal-v1';
const JOURNAL_KEY_PREFIX = 'sovrel.mobile.recovery.operation-journal.v1.';
const MAX_ENTRIES = 500;
const MAX_RELATED_OPERATIONS = 16;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DOMAINS = ['composer', 'inbox', 'model'] as const;
const STATES = ['pending', 'outcome_unknown'] as const;
const PHASES = ['dispatch', 'prompt', 'create_chat', 'send'] as const;
const sharedQueues = new Map<string, Promise<void>>();

export type OperationRecoveryDomain = (typeof DOMAINS)[number];
export type OperationRecoveryState = (typeof STATES)[number];
export type OperationRecoveryPhase = (typeof PHASES)[number];

export interface RecoveryJournalEntry {
  readonly domain: OperationRecoveryDomain;
  readonly operationId: string;
  readonly method: string;
  readonly targetId: string | null;
  readonly fingerprint: string;
  readonly state: OperationRecoveryState;
  readonly phase: OperationRecoveryPhase | null;
  readonly promptId: string | null;
  readonly promptOperationIds: readonly string[];
  readonly createOperationId: string | null;
  readonly chatId: string | null;
  readonly attemptId: string | null;
  readonly recordedAt: number;
}

export type NewRecoveryJournalEntry = Omit<
  RecoveryJournalEntry,
  'state'
> & {
  readonly state?: 'pending';
};

export interface OperationRecoveryJournal {
  load(): Promise<readonly RecoveryJournalEntry[]>;
  begin(
    entry: NewRecoveryJournalEntry,
    options?: { readonly exclusiveDomain?: OperationRecoveryDomain },
  ): Promise<RecoveryJournalEntry>;
  update(
    entry: NewRecoveryJournalEntry,
    options?: { readonly expectedPhase?: OperationRecoveryPhase | null },
  ): Promise<RecoveryJournalEntry>;
  markOutcomeUnknown(operationId: string): Promise<boolean>;
  settle(operationId: string): Promise<boolean>;
}

export interface OperationRecoveryJournalOptions {
  readonly storage?: SecureKeyValueStore;
  readonly maxEntries?: number;
}

interface JournalPartition {
  readonly gatewayId: string;
  readonly deviceId: string;
  readonly userScope: string;
  readonly entries: Map<string, RecoveryJournalEntry>;
}

const EMPTY_UNAVAILABLE_JOURNAL: OperationRecoveryJournal = Object.freeze({
  async load(): Promise<never> {
    throw new Error('recovery_journal_unavailable');
  },
  async begin(): Promise<never> {
    throw new Error('recovery_journal_unavailable');
  },
  async update(): Promise<never> {
    throw new Error('recovery_journal_unavailable');
  },
  async markOutcomeUnknown(): Promise<never> {
    throw new Error('recovery_journal_unavailable');
  },
  async settle(): Promise<never> {
    throw new Error('recovery_journal_unavailable');
  },
});

export { EMPTY_UNAVAILABLE_JOURNAL };

export function createOperationRecoveryJournal(
  scope: OperationRecoveryScope,
  options: OperationRecoveryJournalOptions = {},
): OperationRecoveryJournal {
  const key = `${JOURNAL_KEY_PREFIX}${operationRecoveryScopeKey(scope)}`;
  const storage = options.storage ?? createExpoSecureKeyValueStore();
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  if (
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > MAX_ENTRIES
  ) {
    throw new TypeError('recovery_journal_invalid_limits');
  }
  const exclusive = <T>(task: () => Promise<T>): Promise<T> =>
    sharedExclusive(key, task);

  const read = async (): Promise<JournalPartition> => {
    let raw: string | null;
    try {
      raw = await storage.getItem(key);
    } catch {
      throw new Error('recovery_journal_unreadable');
    }
    if (raw === null) {
      return {
        gatewayId: scope.gatewayId,
        deviceId: scope.deviceId,
        userScope: scope.userScope,
        entries: new Map(),
      };
    }
    return parsePartition(raw, scope, maxEntries);
  };

  const write = async (partition: JournalPartition): Promise<void> => {
    try {
      await storage.setItem(key, serializePartition(partition));
    } catch {
      throw new Error('recovery_journal_unreadable');
    }
  };

  return {
    async load() {
      return exclusive(async () => {
        const partition = await read();
        let changed = false;
        for (const [operationId, entry] of partition.entries) {
          if (entry.state !== 'pending') continue;
          partition.entries.set(
            operationId,
            Object.freeze({ ...entry, state: 'outcome_unknown' }),
          );
          changed = true;
        }
        if (changed) await write(partition);
        return sortedEntries(partition);
      });
    },

    async begin(input, beginOptions) {
      return exclusive(async () => {
        const entry = validateEntry({ ...input, state: 'pending' });
        const exclusiveDomain = beginOptions?.exclusiveDomain;
        if (exclusiveDomain !== undefined && entry.domain !== exclusiveDomain) {
          throw new Error('recovery_journal_invalid');
        }
        const partition = await read();
        if (
          exclusiveDomain !== undefined &&
          [...partition.entries.values()].some(
            (candidate) => candidate.domain === exclusiveDomain,
          )
        ) {
          throw new Error('recovery_journal_conflict');
        }
        const existing = partition.entries.get(entry.operationId);
        if (existing) {
          if (!sameOperationIdentity(existing, entry)) {
            throw new Error('recovery_journal_conflict');
          }
          return existing;
        }
        if (partition.entries.size >= maxEntries) {
          throw new Error('recovery_journal_capacity_exceeded');
        }
        partition.entries.set(entry.operationId, entry);
        await write(partition);
        return entry;
      });
    },

    async update(input, updateOptions) {
      return exclusive(async () => {
        const next = validateEntry({ ...input, state: 'pending' });
        const partition = await read();
        const existing = partition.entries.get(next.operationId);
        if (!existing) throw new Error('recovery_journal_not_found');
        if (!sameOperationIdentity(existing, next)) {
          throw new Error('recovery_journal_conflict');
        }
        if (
          existing.state !== 'pending' ||
          (updateOptions?.expectedPhase !== undefined &&
            existing.phase !== updateOptions.expectedPhase) ||
          !validPhaseAdvance(existing.phase, next.phase)
        ) {
          throw new Error('recovery_journal_superseded');
        }
        partition.entries.set(next.operationId, next);
        await write(partition);
        return next;
      });
    },

    async markOutcomeUnknown(operationId) {
      if (!isMobileOperationId(operationId)) {
        throw new TypeError('recovery_journal_invalid_id');
      }
      return exclusive(async () => {
        const partition = await read();
        const existing = partition.entries.get(operationId);
        if (!existing) return false;
        if (existing.state === 'outcome_unknown') return true;
        partition.entries.set(
          operationId,
          Object.freeze({ ...existing, state: 'outcome_unknown' }),
        );
        await write(partition);
        return true;
      });
    },

    async settle(operationId) {
      if (!isMobileOperationId(operationId)) {
        throw new TypeError('recovery_journal_invalid_id');
      }
      return exclusive(async () => {
        const partition = await read();
        if (!partition.entries.delete(operationId)) return false;
        await write(partition);
        return true;
      });
    },
  };
}

function sharedExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = sharedQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  sharedQueues.set(key, settled);
  void settled.then(() => {
    if (sharedQueues.get(key) === settled) sharedQueues.delete(key);
  });
  return run;
}

function sortedEntries(partition: JournalPartition): readonly RecoveryJournalEntry[] {
  return Object.freeze(
    [...partition.entries.values()].sort(
      (left, right) =>
        left.recordedAt - right.recordedAt ||
        left.operationId.localeCompare(right.operationId),
    ),
  );
}

function serializePartition(partition: JournalPartition): string {
  return decodeUtf8(
    encodeJsonBytes({
      schema: JOURNAL_SCHEMA,
      gatewayId: partition.gatewayId,
      deviceId: partition.deviceId,
      userScope: partition.userScope,
      entries: sortedEntries(partition).map((entry) => ({
        domain: entry.domain,
        operationId: entry.operationId,
        method: entry.method,
        targetId: entry.targetId,
        fingerprint: entry.fingerprint,
        state: entry.state,
        phase: entry.phase,
        promptId: entry.promptId,
        promptOperationIds: [...entry.promptOperationIds],
        createOperationId: entry.createOperationId,
        chatId: entry.chatId,
        attemptId: entry.attemptId,
        recordedAt: entry.recordedAt,
      })),
    }),
  );
}

function parsePartition(
  raw: string,
  expectedScope: OperationRecoveryScope,
  maxEntries: number,
): JournalPartition {
  let value: unknown;
  try {
    value = decodeStrictJson(new TextEncoder().encode(raw));
  } catch {
    throw new Error('recovery_journal_unreadable');
  }
  if (!isRecord(value)) throw new Error('recovery_journal_unreadable');
  try {
    assertExactKeys(
      value,
      ['schema', 'gatewayId', 'deviceId', 'userScope', 'entries'],
    );
  } catch {
    throw new Error('recovery_journal_unreadable');
  }
  if (
    value.schema !== JOURNAL_SCHEMA ||
    value.gatewayId !== expectedScope.gatewayId ||
    value.deviceId !== expectedScope.deviceId ||
    value.userScope !== expectedScope.userScope ||
    !Array.isArray(value.entries) ||
    value.entries.length > maxEntries
  ) {
    throw new Error('recovery_journal_unreadable');
  }
  const entries = new Map<string, RecoveryJournalEntry>();
  for (const rawEntry of value.entries) {
    let entry: RecoveryJournalEntry;
    try {
      entry = validateEntry(rawEntry);
    } catch {
      throw new Error('recovery_journal_unreadable');
    }
    if (entries.has(entry.operationId)) {
      throw new Error('recovery_journal_unreadable');
    }
    entries.set(entry.operationId, entry);
  }
  return {
    gatewayId: expectedScope.gatewayId,
    deviceId: expectedScope.deviceId,
    userScope: expectedScope.userScope,
    entries,
  };
}

function validateEntry(value: unknown): RecoveryJournalEntry {
  if (!isRecord(value)) throw new Error('recovery_journal_invalid');
  try {
    assertExactKeys(
      value,
      [
        'domain',
        'operationId',
        'method',
        'targetId',
        'fingerprint',
        'state',
        'phase',
        'promptId',
        'promptOperationIds',
        'createOperationId',
        'chatId',
        'attemptId',
        'recordedAt',
      ],
    );
    if (
      !DOMAINS.includes(value.domain as OperationRecoveryDomain) ||
      !isMobileOperationId(value.operationId) ||
      typeof value.fingerprint !== 'string' ||
      !SHA256_HEX.test(value.fingerprint) ||
      !STATES.includes(value.state as OperationRecoveryState) ||
      !(
        value.phase === null ||
        PHASES.includes(value.phase as OperationRecoveryPhase)
      ) ||
      !(
        value.createOperationId === null ||
        isMobileOperationId(value.createOperationId)
      ) ||
      !isSafeTimestamp(value.recordedAt)
    ) {
      throw new Error('recovery_journal_invalid');
    }
    const method = assertMethodName(value.method);
    const targetId = nullableId(value.targetId, 256);
    const promptId = nullableId(value.promptId, 256);
    const chatId = nullableId(value.chatId, 256);
    const attemptId = nullableId(value.attemptId, 256);
    if (
      !Array.isArray(value.promptOperationIds) ||
      value.promptOperationIds.length > MAX_RELATED_OPERATIONS ||
      value.promptOperationIds.some((id) => !isMobileOperationId(id)) ||
      new Set(value.promptOperationIds).size !== value.promptOperationIds.length
    ) {
      throw new Error('recovery_journal_invalid');
    }
    for (const text of [
      targetId,
      promptId,
      chatId,
      attemptId,
      ...value.promptOperationIds,
    ]) {
      if (text !== null) assertSafeMetadata(text);
    }
    return Object.freeze({
      domain: value.domain as OperationRecoveryDomain,
      operationId: value.operationId,
      method,
      targetId,
      fingerprint: value.fingerprint,
      state: value.state as OperationRecoveryState,
      phase: value.phase as OperationRecoveryPhase | null,
      promptId,
      promptOperationIds: Object.freeze([...value.promptOperationIds]),
      createOperationId: value.createOperationId as string | null,
      chatId,
      attemptId,
      recordedAt: value.recordedAt,
    });
  } catch {
    throw new Error('recovery_journal_invalid');
  }
}

function nullableId(value: unknown, maxLength: number): string | null {
  if (value === null) return null;
  try {
    return assertRecordId(value, maxLength);
  } catch {
    throw new Error('recovery_journal_invalid');
  }
}

function assertSafeMetadata(value: string): void {
  assertNoSecretText(value);
  assertNoRawAbsolutePath(value);
}

function sameOperationIdentity(
  left: RecoveryJournalEntry,
  right: RecoveryJournalEntry,
): boolean {
  return (
    left.domain === right.domain &&
    left.operationId === right.operationId &&
    left.method === right.method &&
    left.targetId === right.targetId &&
    left.fingerprint === right.fingerprint
  );
}

function validPhaseAdvance(
  existing: OperationRecoveryPhase | null,
  next: OperationRecoveryPhase | null,
): boolean {
  if (existing === next) return true;
  if (existing === 'prompt') return next === 'create_chat' || next === 'send';
  if (existing === 'create_chat') return next === 'send';
  return false;
}
