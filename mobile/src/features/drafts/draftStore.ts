import {
  DRAFT_PARTITION_SCHEMA,
  DRAFT_RECORD_SCHEMA,
  OfflineFoundationError,
  type OfflineClock,
  type OfflineDraft,
  type OfflineDraftTarget,
  type OfflinePersistencePolicy,
  type OfflineScope,
} from '../cache/contracts';
import { OfflinePartitionBackend } from '../cache/nativeStorage';
import { decodeStrictJson, encodeJsonBytes } from '../cache/strictJson';
import {
  assertAllowedKeys,
  assertDraftTarget,
  assertExactKeys,
  assertOfflineScope,
  assertRecordId,
  assertSafeText,
  isRecord,
  isSafeTimestamp,
  readClock,
  sameOfflineScope,
} from '../cache/validation';

const DRAFT_STORAGE_PREFIX = 'sovrel.mobile.drafts.v1:';

export interface DraftStoreLimits {
  readonly maxDraftsPerScope: number;
  readonly maxBytesPerScope: number;
  readonly maxBodyChars: number;
  readonly maxAttachmentIds: number;
}

export const DEFAULT_DRAFT_LIMITS: DraftStoreLimits = Object.freeze({
  maxDraftsPerScope: 100,
  maxBytesPerScope: 1_048_576,
  maxBodyChars: 64_000,
  maxAttachmentIds: 32,
});

export interface OfflineDraftStoreOptions {
  readonly policy: OfflinePersistencePolicy;
  readonly clock: OfflineClock;
  readonly limits?: Partial<DraftStoreLimits>;
}

export interface SaveDraftInput {
  readonly scope: OfflineScope;
  readonly draftId: string;
  readonly target: OfflineDraftTarget;
  readonly body: string;
  readonly attachmentIds?: readonly string[];
}

export interface GetDraftInput {
  readonly scope: OfflineScope;
  readonly draftId: string;
}

interface DraftPartition {
  readonly gatewayId: string;
  readonly userId: string;
  readonly drafts: Map<string, OfflineDraft & { readonly byteLength: number }>;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPositiveLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function assertDraftLimits(value: unknown): DraftStoreLimits {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_limits');
  assertExactKeys(
    value,
    ['maxDraftsPerScope', 'maxBytesPerScope', 'maxBodyChars', 'maxAttachmentIds'],
    'invalid_limits',
  );
  if (
    !isPositiveLimit(value.maxDraftsPerScope) ||
    !isPositiveLimit(value.maxBytesPerScope) ||
    !isPositiveLimit(value.maxBodyChars) ||
    typeof value.maxAttachmentIds !== 'number' ||
    !Number.isSafeInteger(value.maxAttachmentIds) ||
    value.maxAttachmentIds < 0
  ) {
    throw new OfflineFoundationError('invalid_limits');
  }
  return Object.freeze({
    maxDraftsPerScope: value.maxDraftsPerScope,
    maxBytesPerScope: value.maxBytesPerScope,
    maxBodyChars: value.maxBodyChars,
    maxAttachmentIds: value.maxAttachmentIds,
  });
}

function resolveLimits(input: unknown): DraftStoreLimits {
  if (input === undefined) return DEFAULT_DRAFT_LIMITS;
  if (!isRecord(input)) throw new OfflineFoundationError('invalid_limits');
  assertAllowedKeys(
    input,
    [],
    ['maxDraftsPerScope', 'maxBytesPerScope', 'maxBodyChars', 'maxAttachmentIds'],
    'invalid_limits',
  );
  return assertDraftLimits({
    maxDraftsPerScope:
      input.maxDraftsPerScope === undefined
        ? DEFAULT_DRAFT_LIMITS.maxDraftsPerScope
        : input.maxDraftsPerScope,
    maxBytesPerScope:
      input.maxBytesPerScope === undefined
        ? DEFAULT_DRAFT_LIMITS.maxBytesPerScope
        : input.maxBytesPerScope,
    maxBodyChars:
      input.maxBodyChars === undefined
        ? DEFAULT_DRAFT_LIMITS.maxBodyChars
        : input.maxBodyChars,
    maxAttachmentIds:
      input.maxAttachmentIds === undefined
        ? DEFAULT_DRAFT_LIMITS.maxAttachmentIds
        : input.maxAttachmentIds,
  });
}

function serializeDraft(draft: OfflineDraft): Record<string, unknown> {
  return {
    schema: DRAFT_RECORD_SCHEMA,
    draftId: draft.draftId,
    gatewayId: draft.gatewayId,
    userId: draft.userId,
    target: draft.target,
    body: draft.body,
    attachmentIds: [...draft.attachmentIds],
    revision: draft.revision,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
  };
}

function measureDraft(draft: OfflineDraft): number {
  return encodeJsonBytes(serializeDraft(draft)).byteLength;
}

function parseAttachmentIds(
  value: unknown,
  limits: DraftStoreLimits,
): readonly string[] {
  if (!Array.isArray(value) || value.length > limits.maxAttachmentIds) {
    throw new OfflineFoundationError('invalid_record');
  }
  const ids = value.map((entry) => assertRecordId(entry));
  if (new Set(ids).size !== ids.length) {
    throw new OfflineFoundationError('invalid_record');
  }
  return Object.freeze(ids);
}

function parseDraftRecord(
  value: unknown,
  limits: DraftStoreLimits,
  expectedScope?: OfflineScope,
): OfflineDraft & { readonly byteLength: number } {
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_record');
  if (typeof value.schema !== 'string') throw new OfflineFoundationError('invalid_record');
  if (value.schema !== DRAFT_RECORD_SCHEMA) {
    throw new OfflineFoundationError('unknown_schema');
  }
  assertExactKeys(
    value,
    [
      'schema',
      'draftId',
      'gatewayId',
      'userId',
      'target',
      'body',
      'attachmentIds',
      'revision',
      'createdAt',
      'updatedAt',
    ],
    'invalid_record',
  );
  const draftId = assertRecordId(value.draftId, 128);
  const scope = assertOfflineScope({
    gatewayId: value.gatewayId,
    userId: value.userId,
  });
  if (expectedScope && !sameOfflineScope(scope, expectedScope)) {
    throw new OfflineFoundationError('scope_mismatch');
  }
  const target = assertDraftTarget(value.target);
  const body = assertSafeText(value.body, limits.maxBodyChars);
  const attachmentIds = parseAttachmentIds(value.attachmentIds, limits);
  if (
    typeof value.revision !== 'number' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !isSafeTimestamp(value.createdAt) ||
    !isSafeTimestamp(value.updatedAt) ||
    value.updatedAt < value.createdAt
  ) {
    throw new OfflineFoundationError('invalid_record');
  }
  const record: OfflineDraft = Object.freeze({
    schema: DRAFT_RECORD_SCHEMA,
    draftId,
    gatewayId: scope.gatewayId,
    userId: scope.userId,
    target,
    body,
    attachmentIds,
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  });
  const byteLength = measureDraft(record);
  if (byteLength > limits.maxBytesPerScope) {
    throw new OfflineFoundationError('entry_too_large');
  }
  return Object.freeze({ ...record, byteLength });
}

function parsePartition(
  bytes: Uint8Array,
  limits: DraftStoreLimits,
  expectedScope?: OfflineScope,
): DraftPartition {
  const value = decodeStrictJson(bytes);
  if (!isRecord(value)) throw new OfflineFoundationError('invalid_record');
  if (typeof value.schema !== 'string') throw new OfflineFoundationError('invalid_record');
  if (value.schema !== DRAFT_PARTITION_SCHEMA) {
    throw new OfflineFoundationError('unknown_schema');
  }
  assertExactKeys(
    value,
    ['schema', 'gatewayId', 'userId', 'drafts'],
    'invalid_record',
  );
  const scope = assertOfflineScope({
    gatewayId: value.gatewayId,
    userId: value.userId,
  });
  if (expectedScope && !sameOfflineScope(scope, expectedScope)) {
    throw new OfflineFoundationError('scope_mismatch');
  }
  if (!Array.isArray(value.drafts)) {
    throw new OfflineFoundationError('invalid_record');
  }
  const drafts = new Map<string, OfflineDraft & { readonly byteLength: number }>();
  for (const rawDraft of value.drafts) {
    const draft = parseDraftRecord(rawDraft, limits, scope);
    if (drafts.has(draft.draftId)) {
      throw new OfflineFoundationError('invalid_record');
    }
    drafts.set(draft.draftId, draft);
  }
  return { gatewayId: scope.gatewayId, userId: scope.userId, drafts };
}

function serializePartition(partition: DraftPartition): Uint8Array {
  const drafts = [...partition.drafts.values()]
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt || compareText(left.draftId, right.draftId),
    )
    .map(serializeDraft);
  return encodeJsonBytes({
    schema: DRAFT_PARTITION_SCHEMA,
    gatewayId: partition.gatewayId,
    userId: partition.userId,
    drafts,
  });
}

function trimPartition(
  partition: DraftPartition,
  limits: DraftStoreLimits,
  protectedDraftId?: string,
): boolean {
  const sorted = [...partition.drafts.values()].sort(
    (left, right) =>
      left.updatedAt - right.updatedAt ||
      left.createdAt - right.createdAt ||
      compareText(left.draftId, right.draftId),
  );
  let totalCount = sorted.length;
  let totalBytes = sorted.reduce((sum, draft) => sum + draft.byteLength, 0);
  let changed = false;
  for (const draft of sorted) {
    if (
      totalCount <= limits.maxDraftsPerScope &&
      totalBytes <= limits.maxBytesPerScope
    ) {
      break;
    }
    if (draft.draftId === protectedDraftId) continue;
    partition.drafts.delete(draft.draftId);
    totalCount -= 1;
    totalBytes -= draft.byteLength;
    changed = true;
  }
  return changed;
}

function stripByteLength(
  draft: OfflineDraft & { readonly byteLength: number },
): OfflineDraft {
  return Object.freeze({
    schema: draft.schema,
    draftId: draft.draftId,
    gatewayId: draft.gatewayId,
    userId: draft.userId,
    target: draft.target,
    body: draft.body,
    attachmentIds: draft.attachmentIds,
    revision: draft.revision,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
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

function validateAttachments(
  input: readonly string[] | undefined,
  limits: DraftStoreLimits,
): readonly string[] {
  if (input === undefined) return Object.freeze([]);
  if (!Array.isArray(input) || input.length > limits.maxAttachmentIds) {
    throw new OfflineFoundationError('invalid_value');
  }
  const ids = input.map((id) => assertRecordId(id));
  if (new Set(ids).size !== ids.length) {
    throw new OfflineFoundationError('invalid_value');
  }
  return Object.freeze(ids);
}

export class OfflineDraftStore {
  readonly #clock: OfflineClock;
  readonly #limits: DraftStoreLimits;
  readonly #backend: OfflinePartitionBackend;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(options: OfflineDraftStoreOptions) {
    if (!isRecord(options)) throw new OfflineFoundationError('invalid_value');
    assertAllowedKeys(
      options,
      ['policy', 'clock'],
      ['limits'],
      'invalid_value',
    );
    if (
      !options.clock ||
      typeof (options.clock as OfflineClock).now !== 'function'
    ) {
      throw new OfflineFoundationError('invalid_clock');
    }
    this.#clock = options.clock as OfflineClock;
    this.#limits = resolveLimits(options.limits);
    this.#backend = new OfflinePartitionBackend(
      options.policy as OfflinePersistencePolicy,
      DRAFT_STORAGE_PREFIX,
    );
  }

  get limits(): DraftStoreLimits {
    return this.#limits;
  }

  async saveDraft(input: SaveDraftInput): Promise<OfflineDraft> {
    return this.#exclusive(() => this.#saveDraft(input));
  }

  async #saveDraft(input: SaveDraftInput): Promise<OfflineDraft> {
    const validated = validateScopeInput<SaveDraftInput>(
      input,
      ['scope', 'draftId', 'target', 'body'],
      ['attachmentIds'],
    );
    const scope = assertOfflineScope(validated.scope);
    const draftId = assertRecordId(validated.draftId, 128);
    const target = assertDraftTarget(validated.target);
    const body = assertSafeText(validated.body, this.#limits.maxBodyChars);
    const attachmentIds = validateAttachments(validated.attachmentIds, this.#limits);
    const now = readClock(this.#clock);
    const partition = await this.#loadPartition(scope);
    const existing = partition.drafts.get(draftId);
    if (existing && now < existing.updatedAt) {
      throw new OfflineFoundationError('clock_regression');
    }
    const revision = existing ? existing.revision + 1 : 1;
    if (!Number.isSafeInteger(revision)) {
      throw new OfflineFoundationError('invalid_record');
    }
    const record: OfflineDraft = Object.freeze({
      schema: DRAFT_RECORD_SCHEMA,
      draftId,
      gatewayId: scope.gatewayId,
      userId: scope.userId,
      target,
      body,
      attachmentIds,
      revision,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    const byteLength = measureDraft(record);
    if (byteLength > this.#limits.maxBytesPerScope) {
      throw new OfflineFoundationError('entry_too_large');
    }
    const stored = Object.freeze({ ...record, byteLength });
    partition.drafts.set(draftId, stored);
    trimPartition(partition, this.#limits, draftId);
    if (!partition.drafts.has(draftId)) {
      throw new OfflineFoundationError('entry_too_large');
    }
    await this.#savePartition(scope, partition);
    return stripByteLength(stored);
  }

  async getDraft(input: GetDraftInput): Promise<OfflineDraft | null> {
    return this.#exclusive(() => this.#getDraft(input));
  }

  async #getDraft(input: GetDraftInput): Promise<OfflineDraft | null> {
    const validated = validateScopeInput<GetDraftInput>(input, ['scope', 'draftId']);
    const scope = assertOfflineScope(validated.scope);
    const draftId = assertRecordId(validated.draftId, 128);
    const partition = await this.#loadPartition(scope);
    if (trimPartition(partition, this.#limits)) {
      await this.#persistTrimmed(scope, partition);
    }
    const draft = partition.drafts.get(draftId);
    return draft ? stripByteLength(draft) : null;
  }

  async listDrafts(scopeInput: OfflineScope): Promise<readonly OfflineDraft[]> {
    return this.#exclusive(() => this.#listDrafts(scopeInput));
  }

  async #listDrafts(scopeInput: OfflineScope): Promise<readonly OfflineDraft[]> {
    const scope = assertOfflineScope(scopeInput);
    const partition = await this.#loadPartition(scope);
    if (trimPartition(partition, this.#limits)) {
      await this.#persistTrimmed(scope, partition);
    }
    const drafts = [...partition.drafts.values()]
      .sort(
        (left, right) =>
          right.updatedAt - left.updatedAt ||
          right.createdAt - left.createdAt ||
          compareText(left.draftId, right.draftId),
      )
      .map(stripByteLength);
    return Object.freeze(drafts);
  }

  async deleteDraft(input: GetDraftInput): Promise<boolean> {
    return this.#exclusive(() => this.#deleteDraft(input));
  }

  async #deleteDraft(input: GetDraftInput): Promise<boolean> {
    const validated = validateScopeInput<GetDraftInput>(input, ['scope', 'draftId']);
    const scope = assertOfflineScope(validated.scope);
    const draftId = assertRecordId(validated.draftId, 128);
    const partition = await this.#loadPartition(scope);
    if (!partition.drafts.delete(draftId)) return false;
    if (partition.drafts.size === 0) {
      await this.#backend.remove(this.#backend.storageKeyForScope(scope));
    } else {
      await this.#savePartition(scope, partition);
    }
    return true;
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

  async #loadPartition(scope: OfflineScope): Promise<DraftPartition> {
    const storageKey = this.#backend.storageKeyForScope(scope);
    const bytes = await this.#backend.read(storageKey);
    if (!bytes) {
      return { gatewayId: scope.gatewayId, userId: scope.userId, drafts: new Map() };
    }
    const partition = parsePartition(bytes, this.#limits, scope);
    if (
      this.#backend.storageKey(partition.gatewayId, partition.userId) !== storageKey
    ) {
      throw new OfflineFoundationError('scope_mismatch');
    }
    return partition;
  }

  async #savePartition(scope: OfflineScope, partition: DraftPartition): Promise<void> {
    const storageKey = this.#backend.storageKeyForScope(scope);
    await this.#backend.write(storageKey, serializePartition(partition));
  }

  async #persistTrimmed(scope: OfflineScope, partition: DraftPartition): Promise<void> {
    if (partition.drafts.size === 0) {
      await this.#backend.remove(this.#backend.storageKeyForScope(scope));
    } else {
      await this.#savePartition(scope, partition);
    }
  }
}
