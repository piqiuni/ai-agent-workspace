import {
  OfflineFoundationError,
  RECOVERY_PARTITION_SCHEMA,
  RECOVERY_RECORD_SCHEMA,
  type ManualRecoveryStep,
  type OfflineClock,
  type OfflinePersistencePolicy,
  type OfflineScope,
  type OpaqueTargetRef,
  type UnknownWriteRecoveryRecord,
} from '../cache/contracts';
import { OfflinePartitionBackend } from '../cache/nativeStorage';
import { decodeStrictJson, encodeJsonBytes } from '../cache/strictJson';
import {
  assertAllowedKeys,
  assertExactKeys,
  assertMethodName,
  assertOfflineScope,
  assertOpaqueTargetRef,
  assertRecordId,
  isRecord,
  isSafeTimestamp,
  readClock,
  sameOfflineScope,
} from '../cache/validation';

const RECOVERY_STORAGE_PREFIX = 'sovrel.mobile.manual-recovery.v1:';
export const MAX_RECORDS_PER_SCOPE = 500;

export interface ManualRecoveryStoreOptions {
  readonly policy: OfflinePersistencePolicy;
  readonly clock: OfflineClock;
  readonly maxRecordsPerScope?: number;
}

export interface RecordUnknownWriteInput {
  readonly scope: OfflineScope;
  readonly operationId: string;
  readonly method: string;
  readonly target?: OpaqueTargetRef | null;
}

export interface GetManualRecoveryInput {
  readonly scope: OfflineScope;
  readonly operationId: string;
}

interface RecoveryPartition {
  readonly gatewayId: string;
  readonly userId: string;
  readonly records: Map<string, UnknownWriteRecoveryRecord>;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sameTarget(
  left: OpaqueTargetRef | null,
  right: OpaqueTargetRef | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.kind === right.kind && left.id === right.id;
}

function makeManualRecoveryStep(): ManualRecoveryStep {
  return Object.freeze({
    required: true,
    kind: 'inspect_and_start_new_operation',
    autoReplay: false,
  });
}

function serializeRecord(record: UnknownWriteRecoveryRecord): Record<string, unknown> {
  return {
    schema: RECOVERY_RECORD_SCHEMA,
    operationId: record.operationId,
    gatewayId: record.gatewayId,
    userId: record.userId,
    method: record.method,
    target: record.target,
    state: record.state,
    safeToResendSameOperationId: record.safeToResendSameOperationId,
    requiresUserInitiatedNewOperation: record.requiresUserInitiatedNewOperation,
    manualRecovery: record.manualRecovery,
    recordedAt: record.recordedAt,
  };
}

function parseRecord(
  value: unknown,
  expectedScope?: OfflineScope,
): UnknownWriteRecoveryRecord {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_record');
  if (typeof value.schema !== 'string') throw new OfflineFoundationError('invalid_record');
  if (value.schema !== RECOVERY_RECORD_SCHEMA) {
    throw new OfflineFoundationError('unknown_schema');
  }
  assertExactKeys(
    value,
    [
      'schema',
      'operationId',
      'gatewayId',
      'userId',
      'method',
      'target',
      'state',
      'safeToResendSameOperationId',
      'requiresUserInitiatedNewOperation',
      'manualRecovery',
      'recordedAt',
    ],
    'invalid_record',
  );
  const operationId = assertRecordId(value.operationId, 160);
  const scope = assertOfflineScope({
    gatewayId: value.gatewayId,
    userId: value.userId,
  });
  if (expectedScope && !sameOfflineScope(scope, expectedScope)) {
    throw new OfflineFoundationError('scope_mismatch');
  }
  const method = assertMethodName(value.method);
  const target =
    value.target === null ? null : assertOpaqueTargetRef(value.target);
  if (
    value.state !== 'manual_recovery_required' ||
    value.safeToResendSameOperationId !== false ||
    value.requiresUserInitiatedNewOperation !== true ||
    !isSafeTimestamp(value.recordedAt)
  ) {
    throw new OfflineFoundationError('invalid_record');
  }
  if (!isRecord(value.manualRecovery)) {
    throw new OfflineFoundationError('invalid_record');
  }
  assertExactKeys(
    value.manualRecovery,
    ['required', 'kind', 'autoReplay'],
    'invalid_record',
  );
  if (
    value.manualRecovery.required !== true ||
    value.manualRecovery.kind !== 'inspect_and_start_new_operation' ||
    value.manualRecovery.autoReplay !== false
  ) {
    throw new OfflineFoundationError('invalid_record');
  }
  return Object.freeze({
    schema: RECOVERY_RECORD_SCHEMA,
    operationId,
    gatewayId: scope.gatewayId,
    userId: scope.userId,
    method,
    target,
    state: 'manual_recovery_required',
    safeToResendSameOperationId: false,
    requiresUserInitiatedNewOperation: true,
    manualRecovery: makeManualRecoveryStep(),
    recordedAt: value.recordedAt,
  });
}

function parsePartition(
  bytes: Uint8Array,
  expectedScope?: OfflineScope,
  maxRecords = MAX_RECORDS_PER_SCOPE,
): RecoveryPartition {
  const value = decodeStrictJson(bytes);
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_record');
  if (typeof value.schema !== 'string') throw new OfflineFoundationError('invalid_record');
  if (value.schema !== RECOVERY_PARTITION_SCHEMA) {
    throw new OfflineFoundationError('unknown_schema');
  }
  assertExactKeys(
    value,
    ['schema', 'gatewayId', 'userId', 'records'],
    'invalid_record',
  );
  const scope = assertOfflineScope({
    gatewayId: value.gatewayId,
    userId: value.userId,
  });
  if (expectedScope && !sameOfflineScope(scope, expectedScope)) {
    throw new OfflineFoundationError('scope_mismatch');
  }
  if (!Array.isArray(value.records) || value.records.length > maxRecords) {
    throw new OfflineFoundationError('invalid_record');
  }
  const records = new Map<string, UnknownWriteRecoveryRecord>();
  for (const rawRecord of value.records) {
    const record = parseRecord(rawRecord, scope);
    if (records.has(record.operationId)) {
      throw new OfflineFoundationError('invalid_record');
    }
    records.set(record.operationId, record);
  }
  return { gatewayId: scope.gatewayId, userId: scope.userId, records };
}

function serializePartition(partition: RecoveryPartition): Uint8Array {
  const records = [...partition.records.values()]
    .sort(
      (left, right) =>
        left.recordedAt - right.recordedAt ||
        compareText(left.operationId, right.operationId),
    )
    .map(serializeRecord);
  return encodeJsonBytes({
    schema: RECOVERY_PARTITION_SCHEMA,
    gatewayId: partition.gatewayId,
    userId: partition.userId,
    records,
  });
}

function validateScopeInput<T extends { readonly scope: OfflineScope }>(
  input: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): T {
  if (!isRecord(input)) throw new OfflineFoundationError('invalid_value');
  assertAllowedKeys(input, required, optional, 'invalid_value');
  assertOfflineScope(input.scope);
  return input as unknown as T;
}

export class ManualRecoveryStore {
  readonly #clock: OfflineClock;
  readonly #backend: OfflinePartitionBackend;
  readonly #maxRecordsPerScope: number;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ManualRecoveryStoreOptions) {
    if (!isRecord(options)) throw new OfflineFoundationError('invalid_value');
    assertAllowedKeys(
      options,
      ['policy', 'clock'],
      ['maxRecordsPerScope'],
      'invalid_value',
    );
    if (
      !options.clock ||
      typeof (options.clock as OfflineClock).now !== 'function'
    ) {
      throw new OfflineFoundationError('invalid_clock');
    }
    const maxRecords = options.maxRecordsPerScope ?? MAX_RECORDS_PER_SCOPE;
    if (
      typeof maxRecords !== 'number' ||
      !Number.isSafeInteger(maxRecords) ||
      maxRecords < 1 ||
      maxRecords > MAX_RECORDS_PER_SCOPE
    ) {
      throw new OfflineFoundationError('invalid_limits');
    }
    this.#clock = options.clock as OfflineClock;
    this.#maxRecordsPerScope = maxRecords;
    this.#backend = new OfflinePartitionBackend(
      options.policy as OfflinePersistencePolicy,
      RECOVERY_STORAGE_PREFIX,
    );
  }

  async recordUnknownWrite(
    input: RecordUnknownWriteInput,
  ): Promise<UnknownWriteRecoveryRecord> {
    return this.#exclusive(() => this.#recordUnknownWrite(input));
  }

  async #recordUnknownWrite(
    input: RecordUnknownWriteInput,
  ): Promise<UnknownWriteRecoveryRecord> {
    const validated = validateScopeInput<RecordUnknownWriteInput>(
      input,
      ['scope', 'operationId', 'method'],
      ['target'],
    );
    const scope = assertOfflineScope(validated.scope);
    const operationId = assertRecordId(validated.operationId, 160);
    const method = assertMethodName(validated.method);
    const target =
      validated.target === undefined || validated.target === null
        ? null
        : assertOpaqueTargetRef(validated.target);
    const partition = await this.#loadPartition(scope);
    const existing = partition.records.get(operationId);
    if (existing) {
      if (existing.method !== method || !sameTarget(existing.target, target)) {
        throw new OfflineFoundationError('recovery_conflict');
      }
      return existing;
    }
    if (partition.records.size >= this.#maxRecordsPerScope) {
      throw new OfflineFoundationError('recovery_capacity_exceeded');
    }
    const now = readClock(this.#clock);
    const record: UnknownWriteRecoveryRecord = Object.freeze({
      schema: RECOVERY_RECORD_SCHEMA,
      operationId,
      gatewayId: scope.gatewayId,
      userId: scope.userId,
      method,
      target,
      state: 'manual_recovery_required',
      safeToResendSameOperationId: false,
      requiresUserInitiatedNewOperation: true,
      manualRecovery: makeManualRecoveryStep(),
      recordedAt: now,
    });
    partition.records.set(operationId, record);
    await this.#savePartition(scope, partition);
    return record;
  }

  async getManualRecovery(
    input: GetManualRecoveryInput,
  ): Promise<UnknownWriteRecoveryRecord | null> {
    return this.#exclusive(() => this.#getManualRecovery(input));
  }

  async #getManualRecovery(
    input: GetManualRecoveryInput,
  ): Promise<UnknownWriteRecoveryRecord | null> {
    const validated = validateScopeInput<GetManualRecoveryInput>(
      input,
      ['scope', 'operationId'],
    );
    const scope = assertOfflineScope(validated.scope);
    const operationId = assertRecordId(validated.operationId, 160);
    const partition = await this.#loadPartition(scope);
    return partition.records.get(operationId) ?? null;
  }

  async listManualRecovery(
    scopeInput: OfflineScope,
  ): Promise<readonly UnknownWriteRecoveryRecord[]> {
    return this.#exclusive(() => this.#listManualRecovery(scopeInput));
  }

  async #listManualRecovery(
    scopeInput: OfflineScope,
  ): Promise<readonly UnknownWriteRecoveryRecord[]> {
    const scope = assertOfflineScope(scopeInput);
    const partition = await this.#loadPartition(scope);
    const records = [...partition.records.values()].sort(
      (left, right) =>
        right.recordedAt - left.recordedAt ||
        compareText(left.operationId, right.operationId),
    );
    return Object.freeze(records);
  }

  async clearScope(scopeInput: OfflineScope): Promise<void> {
    return this.#exclusive(async () => {
      const scope = assertOfflineScope(scopeInput);
      await this.#backend.remove(this.#backend.storageKeyForScope(scope));
    });
  }

  async clearAll(): Promise<void> {
    return this.#exclusive(async () => {
      const keys = await this.#backend.listKeys();
      await this.#backend.applyBatch(new Map(), keys);
    });
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(operation, operation);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #loadPartition(scope: OfflineScope): Promise<RecoveryPartition> {
    const storageKey = this.#backend.storageKeyForScope(scope);
    const bytes = await this.#backend.read(storageKey);
    if (!bytes) {
      return { gatewayId: scope.gatewayId, userId: scope.userId, records: new Map() };
    }
    const partition = parsePartition(bytes, scope, this.#maxRecordsPerScope);
    if (
      this.#backend.storageKey(partition.gatewayId, partition.userId) !== storageKey
    ) {
      throw new OfflineFoundationError('scope_mismatch');
    }
    return partition;
  }

  async #savePartition(scope: OfflineScope, partition: RecoveryPartition): Promise<void> {
    const storageKey = this.#backend.storageKeyForScope(scope);
    await this.#backend.write(storageKey, serializePartition(partition));
  }
}
