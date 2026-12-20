import {
  OfflineFoundationError,
  type CachedReadModel,
  type OfflineScope,
} from './contracts';
import {
  OfflineReadModelCache,
  type ReadModelSnapshotEntry,
} from './cacheStore';
import {
  assertAllowedKeys,
  assertExactKeys,
  assertOfflineScope,
  isRecord,
  sameOfflineScope,
} from './validation';

export interface AuthenticatedReconnectProof {
  readonly authenticated: true;
  readonly gatewayId: string;
  readonly userId: string;
}

export interface ReadOnlyCacheSnapshot {
  readonly scope: OfflineScope;
  readonly entries: readonly ReadModelSnapshotEntry[];
}

/**
 * The implementation is supplied only after the transport has completed
 * authentication, capability negotiation, and authorization refresh.
 */
export interface ReadOnlyCacheSnapshotSource {
  readSnapshot(input: {
    readonly scope: OfflineScope;
  }): Promise<ReadOnlyCacheSnapshot>;
}

export interface OfflineReconnectView {
  readonly state: 'stale-cache';
  readonly readOnly: true;
  readonly writeAuthority: 'none';
  readonly cache: readonly CachedReadModel[];
}

export interface ReadOnlyResyncView {
  readonly state: 'ready';
  readonly readOnly: true;
  readonly writeAuthority: 'none';
  readonly cache: readonly CachedReadModel[];
}

export interface AuthenticatedResyncInput {
  readonly scope: OfflineScope;
  readonly authentication: AuthenticatedReconnectProof;
  readonly source: ReadOnlyCacheSnapshotSource;
}

function assertAuthenticatedProof(
  value: unknown,
  expectedScope: OfflineScope,
): void {
  if (!isRecord(value)) throw new OfflineFoundationError('authentication_required');
  try {
    assertExactKeys(
      value,
      ['authenticated', 'gatewayId', 'userId'],
      'invalid_resync_snapshot',
    );
  } catch (error) {
    if (error instanceof OfflineFoundationError) {
      throw new OfflineFoundationError('authentication_required');
    }
    throw error;
  }
  const proof = value as {
    authenticated?: unknown;
    gatewayId?: unknown;
    userId?: unknown;
  };
  if (
    proof.authenticated !== true ||
    proof.gatewayId !== expectedScope.gatewayId ||
    proof.userId !== expectedScope.userId
  ) {
    throw new OfflineFoundationError('authentication_required');
  }
}

function parseSnapshot(
  value: unknown,
  expectedScope: OfflineScope,
): readonly ReadModelSnapshotEntry[] {
  if (!isRecord(value)) {
    throw new OfflineFoundationError('invalid_resync_snapshot');
  }
  assertExactKeys(value, ['scope', 'entries'], 'invalid_resync_snapshot');
  const scope = assertOfflineScope(value.scope);
  if (!sameOfflineScope(scope, expectedScope)) {
    throw new OfflineFoundationError('scope_mismatch');
  }
  if (!Array.isArray(value.entries)) {
    throw new OfflineFoundationError('invalid_resync_snapshot');
  }
  for (const entry of value.entries) {
    if (!isRecord(entry)) {
      throw new OfflineFoundationError('invalid_resync_snapshot');
    }
    assertAllowedKeys(
      entry,
      ['namespace', 'key', 'value'],
      [],
      'invalid_resync_snapshot',
    );
  }
  return value.entries as ReadModelSnapshotEntry[];
}

/**
 * Reconnect and resync can only read an authenticated snapshot and replace
 * cached read models. This class has no write or replay dependency.
 */
export class ReadOnlyCacheReconnectCoordinator {
  readonly #cache: OfflineReadModelCache;

  constructor(cache: OfflineReadModelCache) {
    this.#cache = cache;
  }

  async prepare(scopeInput: OfflineScope): Promise<OfflineReconnectView> {
    const scope = assertOfflineScope(scopeInput);
    const cache = await this.#cache.listReadModels({ scope });
    return Object.freeze({
      state: 'stale-cache',
      readOnly: true,
      writeAuthority: 'none',
      cache,
    });
  }

  async resync(input: AuthenticatedResyncInput): Promise<ReadOnlyResyncView> {
    if (!isRecord(input)) {
      throw new OfflineFoundationError('invalid_resync_snapshot');
    }
    assertExactKeys(
      input,
      ['scope', 'authentication', 'source'],
      'invalid_resync_snapshot',
    );
    const scope = assertOfflineScope(input.scope);
    assertAuthenticatedProof(input.authentication, scope);
    if (
      !input.source ||
      typeof (input.source as ReadOnlyCacheSnapshotSource).readSnapshot !== 'function'
    ) {
      throw new OfflineFoundationError('invalid_resync_snapshot');
    }
    let rawSnapshot: unknown;
    try {
      rawSnapshot = await (input.source as ReadOnlyCacheSnapshotSource).readSnapshot({
        scope,
      });
    } catch (error) {
      if (error instanceof OfflineFoundationError) throw error;
      throw new OfflineFoundationError('resync_failed');
    }
    const entries = parseSnapshot(rawSnapshot, scope);
    const replaced = await this.#cache.replaceReadSnapshot(scope, entries);
    return Object.freeze({
      state: 'ready',
      readOnly: true,
      writeAuthority: 'none',
      cache: replaced.entries,
    });
  }
}
