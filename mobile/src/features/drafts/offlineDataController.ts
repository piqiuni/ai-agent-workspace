import {
  OfflineFoundationError,
  OfflineReadModelCache,
  ReadOnlyCacheReconnectCoordinator,
  type AuthenticatedResyncInput,
  type CachedReadModel,
  type GetReadModelInput,
  type OfflineCacheLimits,
  type OfflineClock,
  type OfflinePersistencePolicy,
  type OfflineScope,
  type PutReadModelInput,
  type UnknownWriteRecoveryRecord,
} from '../cache';
import { assertOfflineScope } from '../cache/validation';
import {
  OfflineDraftStore,
  type DraftStoreLimits,
  type GetDraftInput,
  type SaveDraftInput,
} from './draftStore';
import {
  ManualRecoveryStore,
  type RecordUnknownWriteInput,
} from './manualRecovery';
import type { OfflineDraft } from '../cache/contracts';

export interface OfflineDataView {
  readonly state: 'stale-cache' | 'ready';
  readonly readOnly: true;
  readonly writeAuthority: 'none';
  readonly cache: readonly CachedReadModel[];
  readonly drafts: readonly OfflineDraft[];
  readonly manualRecovery: readonly UnknownWriteRecoveryRecord[];
}

export interface OfflineDataControllerOptions {
  readonly cache: OfflineReadModelCache;
  readonly drafts: OfflineDraftStore;
  readonly manualRecovery: ManualRecoveryStore;
  readonly reconnect?: ReadOnlyCacheReconnectCoordinator;
}

export interface CreateOfflineDataControllerOptions {
  readonly policy: OfflinePersistencePolicy;
  readonly clock: OfflineClock;
  readonly cacheLimits: OfflineCacheLimits;
  readonly draftLimits?: Partial<DraftStoreLimits>;
}

/**
 * Product entry point for offline data. It exposes read-only browsing, manual
 * drafts, recovery projection, and clearing. It deliberately has no transport
 * dependency, so saving a draft or reconnecting cannot dispatch a write.
 */
export class OfflineDataController {
  readonly #cache: OfflineReadModelCache;
  readonly #drafts: OfflineDraftStore;
  readonly #manualRecovery: ManualRecoveryStore;
  readonly #reconnect: ReadOnlyCacheReconnectCoordinator;

  constructor(options: OfflineDataControllerOptions) {
    this.#cache = options.cache;
    this.#drafts = options.drafts;
    this.#manualRecovery = options.manualRecovery;
    this.#reconnect =
      options.reconnect ?? new ReadOnlyCacheReconnectCoordinator(options.cache);
  }

  async browse(scopeInput: OfflineScope): Promise<OfflineDataView> {
    const scope = assertOfflineScope(scopeInput);
    const prepared = await this.#reconnect.prepare(scope);
    return this.#view(prepared.state, scope, prepared.cache);
  }

  async resync(input: AuthenticatedResyncInput): Promise<OfflineDataView> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new OfflineFoundationError('invalid_resync_snapshot');
    }
    const scope = assertOfflineScope(input.scope);
    const resynced = await this.#reconnect.resync(input);
    return this.#view(resynced.state, scope, resynced.cache);
  }

  saveDraft(input: SaveDraftInput): Promise<OfflineDraft> {
    return this.#drafts.saveDraft(input);
  }

  getDraft(input: GetDraftInput): Promise<OfflineDraft | null> {
    return this.#drafts.getDraft(input);
  }

  putReadModel(
    scopeInput: OfflineScope,
    input: Omit<PutReadModelInput, 'scope'>,
  ): Promise<CachedReadModel> {
    const scope = assertOfflineScope(scopeInput);
    return this.#cache.putReadModel({ ...input, scope });
  }

  getReadModel(
    scopeInput: OfflineScope,
    input: Omit<GetReadModelInput, 'scope'>,
  ): Promise<CachedReadModel | null> {
    const scope = assertOfflineScope(scopeInput);
    return this.#cache.getReadModel({ ...input, scope });
  }

  deleteDraft(input: GetDraftInput): Promise<boolean> {
    return this.#drafts.deleteDraft(input);
  }

  recordUnknownWrite(
    input: RecordUnknownWriteInput,
  ): Promise<UnknownWriteRecoveryRecord> {
    return this.#manualRecovery.recordUnknownWrite(input);
  }

  async clearScope(scopeInput: OfflineScope): Promise<void> {
    const scope = assertOfflineScope(scopeInput);
    await this.#runAll([
      () => this.#cache.clearScope(scope),
      () => this.#drafts.clearScope(scope),
      () => this.#manualRecovery.clearScope(scope),
    ]);
  }

  async clearAll(): Promise<void> {
    await this.#runAll([
      () => this.#cache.clearAll(),
      () => this.#drafts.clearAll(),
      () => this.#manualRecovery.clearAll(),
    ]);
  }

  async #view(
    state: 'stale-cache' | 'ready',
    scope: OfflineScope,
    cache: readonly CachedReadModel[],
  ): Promise<OfflineDataView> {
    const [drafts, manualRecovery] = await Promise.all([
      this.#drafts.listDrafts(scope),
      this.#manualRecovery.listManualRecovery(scope),
    ]);
    return Object.freeze({
      state,
      readOnly: true,
      writeAuthority: 'none',
      cache,
      drafts,
      manualRecovery,
    });
  }

  async #runAll(operations: readonly (() => Promise<void>)[]): Promise<void> {
    let firstError: unknown = null;
    for (const operation of operations) {
      try {
        await operation();
      } catch (error) {
        if (firstError === null) firstError = error;
      }
    }
    if (firstError !== null) throw firstError;
  }
}

export function createOfflineDataController(
  options: CreateOfflineDataControllerOptions,
): OfflineDataController {
  const cache = new OfflineReadModelCache({
    policy: options.policy,
    clock: options.clock,
    limits: options.cacheLimits,
  });
  const drafts = new OfflineDraftStore({
    policy: options.policy,
    clock: options.clock,
    limits: options.draftLimits,
  });
  const manualRecovery = new ManualRecoveryStore({
    policy: options.policy,
    clock: options.clock,
  });
  return new OfflineDataController({
    cache,
    drafts,
    manualRecovery,
    reconnect: new ReadOnlyCacheReconnectCoordinator(cache),
  });
}
